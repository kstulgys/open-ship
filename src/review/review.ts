// The Review engine. A Review has four steps. Find: the Lenses of the Review level run in parallel as subagents,
// each with the diff and a read-only checkout of the head commit. Verify: a verifier subagent tries to disprove each
// Candidate finding. Rank: Findings get their final Severity and an order. Post: inline comments, a summary in the
// review body, and an "Open Ship Review" Check that always ends neutral.
//
// The ReviewRun saga of the Instance program (`src/program/review-saga.ts`) carries a Review out: it runs each step of
// `ReviewSteps` in an activity, and each agent in an activity of its own. The steps read and record the facts of the
// Review through `ReviewFacts`, which the saga keeps in typed aggregate state.
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { StartRunResult } from "../runs/workflow.ts";
import { type RunStop, stopVerb } from "../runs/stops.ts";
import { type Forge, type PullRequestRef, type RepoRef, type ReviewThread, shortSha } from "../forge/forge.ts";
import type { PullRequestInfo } from "../forge/webhooks.ts";
import { mappedRole, type ModelRoleName, type ReviewLevel } from "../instance-config/instance-config.ts";
import { type PaidBy, payerLine } from "../models/models.ts";
import { postSpendNotice, type SpendAccount, type SpendStop } from "../spend/spend.ts";
import { errorText } from "../shared/errors.ts";
import { exists } from "../shared/files.ts";
import { commentableLines, fileDiff } from "./diff.ts";
import {
	type Candidate,
	checkOutput,
	type Finding,
	findingId,
	inlineComment,
	type LensFinding,
	mergeDuplicates,
	mergeSameProblems,
	nearbyCandidates,
	parseFindingComment,
	reviewBody,
	type Severity,
	sortFindings,
} from "./findings.ts";
import {
	type EarlierFinding,
	earlierFinding,
	earlierFindingsPrompt,
	type FollowUpStatus,
	followUpFindingPrompt,
	matchEarlier,
	openFindingThreads,
	resolvedNotes,
} from "./continuity.ts";
import { instructionsPrompt, readReviewInstructions, type ReviewInstructions } from "./instructions.ts";
import { reviewRunName } from "./result.ts";
import { LEVEL_LENSES, type LensName } from "./lenses.ts";

export const REVIEW_CHECK_NAME = "Open Ship Review";
/** The title of the Review Check when the Spend left under a limit cannot pay for one Review. */
export const SKIPPED_REVIEW_TITLE = "Skipped: Spend left is below the cost of one Review";
/** The end of the external ID of the Skipped Check: the external ID of the Review Check of the head commit, then this. */
export const SKIPPED_SUFFIX = "/skipped";

export type { Finding, Severity } from "./findings.ts";

/** The output tools of the Review agents (see `review-agents.ts`). */
export const LENS_OUTPUT = "submit_findings";
export const FOLLOW_UP_OUTPUT = "submit_follow_up";
export const VERDICT_OUTPUT = "submit_verdict";

type FollowUp = { status: FollowUpStatus; reason: string };

/** `same_as`: the number of a nearby Candidate finding of another Lens that describes the same problem. */
type Verdict = { verdict: "confirmed" | "disproved"; severity: Severity; reason: string; same_as?: number };

export type ReviewInput = {
	owner: string;
	repo: string;
	number: number;
	title: string;
	body: string;
	headSha: string;
	/** The base branch, where the Review instructions and the Repo config with the Spend limits are read. */
	baseRef?: string;
	level: ReviewLevel;
	/**
	 * An automatic Review: reuse the last Review of the pull request when the diff is the same, and review only the
	 * change since the last Review when the head commit of that Review is an ancestor of this one.
	 */
	reuse: boolean;
	/** The external ID of the Check that a person asked to run again; the Review writes that Check, not a new one. */
	check?: string;
};

type CheckText = { title: string; summary: string; text?: string };

/** The last Review of a pull request that ran its Lenses and has a result. Reuse reads it. */
export type LastReview = {
	readonly headSha: string;
	readonly diffHash: string;
	readonly output: CheckText;
	readonly runName?: string;
	readonly level?: ReviewLevel;
	/**
	 * The IDs of the open Important Finding threads of the pull request when the Review completed. When a thread of
	 * this list is resolved, an unchanged diff does not reuse the Review.
	 */
	readonly importantThreads?: readonly string[];
};

/** The last Review that a later automatic Review builds on: its head commit and its Run name. */
export type Since = { headSha: string; runName: string };

/** What a Review Run knows between its steps. The saga keeps it from the results of its activities. */
export type ReviewState = {
	checkId: number | null;
	/** The checkout folder, relative to the checkout folder of the Instance. */
	checkout: string | null;
	/** `null` until the find step ends, and after it when no Lens gave a result. */
	candidates: Candidate[] | null;
	/** `null` when the Review has no result. */
	findings: Finding[] | null;
	diffHash: string | null;
	reused: LastReview | null;
	/** Set when this Review covers only the change since the last Review. */
	since: Since | null;
	/** The Review instructions from the base branch. */
	instructions: ReviewInstructions | null;
	/** The Findings of earlier Reviews whose threads were open, with their follow-up status. */
	earlier: EarlierFinding[] | null;
	/** Why the Lenses gave no result, such as a model error, when no Lens gave one. */
	lensErrors?: string[];
	/** Why verifiers gave no verdict, such as a model error; the Candidate findings they did not verify stay. */
	verifierErrors?: string[];
};

/** The state of a Review Run before its first step. */
export function initialReviewState(): ReviewState {
	return { checkId: null, checkout: null, candidates: null, findings: null, diffHash: null, reused: null, since: null, instructions: null, earlier: null };
}

/** The facts of a Review that outlive a step, as the saga keeps them on the aggregates. */
export interface ReviewFacts {
	/** The last Review of the pull request; `null` for none. */
	lastReview(): Promise<LastReview | null>;
	/** The open Findings that the Review Run `runName` recorded; `null` when it recorded none. */
	findingsOf(runName: string): Promise<readonly Finding[] | null>;
	/** How many comments the thread had when a follow-up disproved it; `undefined` when none did. */
	disprovedComments(threadId: string): Promise<number | undefined>;
	recordDisproved(threadId: string, comments: number): Promise<void>;
	/** The Review level of the Review that writes the Review Check `externalId`. */
	setLevel(externalId: string, level: ReviewLevel): Promise<void>;
	/** This Run resolves these Finding threads of earlier Reviews. */
	recordResolved(threadIds: readonly string[]): Promise<void>;
	/** Whether this Run posted its review. */
	posted(): Promise<boolean>;
	/** This Run posted its review, with these open Findings, the newest of its head commit. */
	recordPosted(open: readonly Finding[]): Promise<void>;
	/** The Review that writes the Check `externalId` answered now; `last` is the Review that Reuse builds on next. */
	recordAnswer(externalId: string, last: LastReview | null): Promise<void>;
	/**
	 * The Run ends now: a later request may start the next Review of its head commit. It comes before the Check
	 * completes, so a person who reads the completed Check and asks again starts a new Review.
	 */
	finish(): Promise<void>;
	/** Whether this Run completed its Review Check. */
	checkCompleted(): Promise<boolean>;
	recordCheckCompleted(): Promise<void>;
}

/** What a step of a Review Run gets from the saga: the Run, its Payer, the Forge and the facts. */
export interface ReviewRunOf {
	readonly runName: string;
	readonly paidBy: PaidBy;
	readonly forge: Forge;
	readonly facts: ReviewFacts;
}

/** One agent of a Review Run: its key in the Run, and what the Run asks of it. */
export interface ReviewAgentAsk {
	readonly key: string;
	readonly role: ModelRoleName;
	/** The name of the output tool. */
	readonly output: string;
	/** The read-only checkout of the head commit. */
	readonly checkout?: string;
	/** The prompt. It reads the diff from the Forge. */
	prompt(forge: Forge): Promise<string>;
}

/** What one agent gave: the input of its output tool, or none and why (a model error), when it ended without one. */
export interface AgentResult<T> {
	readonly value?: T;
	readonly error?: string;
}

/** The plan of the follow-up step: the earlier Findings with open threads, and which of them a follow-up asks about. */
export interface FollowUpPlan {
	readonly found: EarlierFinding[];
	/** The number of comments of each thread now. */
	readonly comments: number[];
	/** For each Finding: `true` when a follow-up disproved its thread before and no comment came since. */
	readonly known: boolean[];
}

export interface ReviewRequest {
	readonly repo: RepoRef;
	readonly pullRequest: PullRequestInfo;
	readonly deliveryId: string;
	/** The Review level for this Run. Default: the level of the engine options. */
	readonly level?: ReviewLevel;
	/**
	 * `automatic`: an event that the Repo config or a subscription turns into a Review; at most one Review per head
	 * commit, and an unchanged diff reuses the last Review. `command`: a person asked; a new Review starts when no
	 * Review of the head commit is running.
	 */
	readonly trigger: "automatic" | "command";
	/** The GitHub login of the Payer; none when no Member causes the Review. */
	readonly payer?: string;
	/**
	 * The external ID of the Review Check that a person asked to run again with its re-run button. The Review writes
	 * that Check again instead of a new one.
	 */
	readonly check?: string;
}

/** Starts Review Runs, as the Instance program keeps them. */
export interface ReviewStarter {
	/** The last Review of the pull request; `null` for none. */
	lastReview(pr: PullRequestRef): Promise<LastReview | null>;
	/**
	 * Start a Review Run named `name` unless `requestId` started one before or a Run of the name blocks it. The starter
	 * decides the Payer from `payer` and `roles`, and calls `spendStopped` only when the Instance Credential may pay.
	 */
	start(run: {
		readonly name: string;
		readonly requestId: string;
		readonly again: "never" | "when-idle";
		readonly payer?: string;
		readonly roles: readonly ModelRoleName[];
		readonly spendStopped?: () => Promise<boolean>;
		readonly input: ReviewInput;
	}): Promise<StartRunResult>;
}

export interface ReviewEngineOptions {
	/** Folder for the read-only checkouts of head commits. Each Review removes its own when it ends. */
	readonly checkoutDir: string;
	/** The Review level when a request names none. */
	readonly level: ReviewLevel;
	/** The Model roles the Instance config maps. The verifier roles fall back to the next one that is mapped. */
	readonly roles: ReadonlySet<ModelRoleName>;
	/** Starts the Review Runs. */
	readonly starter: ReviewStarter;
	/**
	 * Called when a Review ran its Lenses and posted its Findings, before its Check completes. The Spend ledger records
	 * it for the expected cost of one Review. A restart can repeat the call.
	 */
	readonly onReviewed?: (runName: string, repo: string, level: ReviewLevel) => unknown;
	/** Called when a Review has completed its Check, so that a Policy that reads the Review is evaluated again. */
	readonly onDone?: (pr: PullRequestRef, headSha: string, runName: string) => Promise<unknown>;
	/**
	 * Called after a Review posted at least one Important Finding, so the Steward session of the pull request can act
	 * on it. `requestId` is the same when a restart repeats the call.
	 */
	readonly onImportantFindings?: (pr: PullRequestRef, requestId: string) => Promise<unknown>;
}

/** The steps of a Review Run. Each one is idempotent: a step that a restart cuts off runs again. */
export interface ReviewSteps {
	readonly initial: () => ReviewState;
	/** The Agent, Repo and pull request that the model calls of the Review spend on. */
	account(input: ReviewInput): SpendAccount;
	/** The Model roles that the Review may call. They decide what pays. */
	roles(input: ReviewInput): ModelRoleName[];
	/** Write the Review Check as queued. Gives the Check id. */
	start(input: ReviewInput, run: ReviewRunOf): Promise<number>;
	/** Reuse an earlier Review (`reused` set), or download the checkout of the head commit. */
	checkout(input: ReviewInput, run: ReviewRunOf): Promise<Pick<ReviewState, "diffHash" | "reused" | "checkout" | "since">>;
	/** The Review instructions of the base branch; `undefined` for a Run with no base branch, which also skips the follow-up. */
	instructions(input: ReviewInput, run: ReviewRunOf): Promise<ReviewInstructions | null | undefined>;
	followUpPlan(input: ReviewInput, run: ReviewRunOf): Promise<FollowUpPlan>;
	followUpAsk(input: ReviewInput, state: ReviewState, finding: EarlierFinding): ReviewAgentAsk;
	/** Close the threads that follow-ups found fixed, and note the ones they disproved. Gives the earlier Findings. */
	followUpApply(input: ReviewInput, plan: FollowUpPlan, results: readonly (AgentResult<FollowUp> | undefined)[], run: ReviewRunOf): Promise<EarlierFinding[]>;
	/** Mark the Check in progress, and read the diff and the scope of the Review. */
	findStart(input: ReviewInput, state: ReviewState, run: ReviewRunOf): Promise<Pick<ReviewState, "checkId" | "diffHash" | "since">>;
	lenses(input: ReviewInput): readonly LensName[];
	lensAsk(input: ReviewInput, state: ReviewState, lens: LensName): ReviewAgentAsk;
	/** The Candidate findings of the Lenses; `verify` when one needs a verifier. */
	findMerge(
		input: ReviewInput,
		state: ReviewState,
		reports: readonly AgentResult<{ findings: LensFinding[] }>[],
		run: ReviewRunOf,
	): Promise<{ verify: boolean; state: Pick<ReviewState, "candidates" | "findings" | "lensErrors"> }>;
	/** The verifier of each Candidate finding; `undefined` for one that the Review level does not verify. */
	verifyAsks(input: ReviewInput, state: ReviewState): (ReviewAgentAsk | undefined)[];
	verifyMerge(input: ReviewInput, state: ReviewState, verdicts: readonly (AgentResult<Verdict> | undefined)[], run: ReviewRunOf): Promise<Pick<ReviewState, "findings" | "verifierErrors">>;
	/** Post the review, record the Findings, and complete the Check. */
	post(input: ReviewInput, state: ReviewState, run: ReviewRunOf): Promise<void>;
	/** A stop ended the Run: say why, and complete the Check. */
	stop(input: ReviewInput, state: ReviewState, run: ReviewRunOf, stop: RunStop): Promise<void>;
	/** An error ended the Run: complete the Check neutral and say why. */
	fail(input: ReviewInput, state: ReviewState, run: ReviewRunOf, error: string): Promise<void>;
}

export interface ReviewEngine {
	/** Start a Review. `spendStopped`: the Spend check before the start. */
	start(request: ReviewRequest, spendStopped?: () => Promise<boolean>): Promise<StartRunResult>;
	/**
	 * Skip a Review that the Spend left cannot pay for: complete a Review Check of the head commit as neutral and post
	 * one comment per head commit that names the limit. The Check has no Severity line, so `open-ship/code_review` has
	 * no result. It has its own external ID, so it never replaces the Check of a Review that ran.
	 */
	skip(request: ReviewRequest, stop: SpendStop): Promise<void>;
	readonly steps: ReviewSteps;
}

/** The Steps names that make no model call, so a Spend limit does not stop them. */
export const FREE_REVIEW_STEPS = ["start", "checkout", "instructions", "post"] as const;

export function createReviewEngine(forge: Forge, options: ReviewEngineOptions): ReviewEngine {
	function verifierRole(level: ReviewLevel): ModelRoleName {
		return mappedRole(options.roles, level === "deep" ? "deep_verifier" : "verifier");
	}

	/** The checkout folder of a Review, from its state; `undefined` when it has none. */
	function checkoutOf(state: ReviewState): string | undefined {
		return state.checkout === null ? undefined : resolve(options.checkoutDir, state.checkout);
	}

	async function removeCheckout(state: ReviewState): Promise<void> {
		const folder = checkoutOf(state);
		if (folder === undefined) return;
		await rm(folder, { recursive: true, force: true });
		await rm(`${folder}.ready`, { force: true });
	}

	/** Complete the Review Check once: a Run that completed it before writes nothing. */
	async function completeCheck(run: ReviewRunOf, repo: RepoRef, checkId: number, output: CheckText): Promise<void> {
		if (await run.facts.checkCompleted()) return;
		await run.facts.finish();
		await run.forge.updateCheck(repo, checkId, { status: "completed", conclusion: "neutral", output });
		await run.facts.recordCheckCompleted();
	}

	/**
	 * The last Review that an automatic Review can build on: one at the same Review level whose head commit is an
	 * ancestor of the new head commit, with a change between them and no merge commit. `null` gives a full Review.
	 */
	async function sinceLastReview(input: ReviewInput, last: LastReview | null, forge: Forge): Promise<Since | null> {
		if (!last || last.runName === undefined || last.level !== input.level || last.headSha === input.headSha) return null;
		const since: Since = { headSha: last.headSha, runName: last.runName };
		return (await changeSince(input, since, forge)) === undefined ? null : since;
	}

	/**
	 * The Findings of the last Review that are still open and that this Review did not report again: a Finding whose
	 * thread is open, or one with no thread. A Review that covers only the new change counts them too.
	 */
	async function openEarlierFindings(pr: PullRequestRef, since: Since, findings: readonly Finding[], run: ReviewRunOf): Promise<Finding[]> {
		const recorded = await run.facts.findingsOf(since.runName);
		if (recorded === null) return [];
		const resolved = new Map<string, boolean>();
		for (const thread of await run.forge.listReviewThreads(pr)) {
			const first = thread.comments[0];
			const id = first?.mine ? parseFindingComment(first.body)?.id : undefined;
			if (id !== undefined) resolved.set(id, thread.resolved);
		}
		const reported = new Set(findings.map((f) => f.id));
		return recorded.filter((f) => f.id !== undefined && !reported.has(f.id) && resolved.get(f.id) !== true);
	}

	const prOf = (input: ReviewInput): PullRequestRef => ({ repo: { owner: input.owner, name: input.repo }, number: input.number });

	/** The scope of a Review that covers only the change since the last Review, as the Lenses see it. */
	async function scopeOf(input: ReviewInput, state: ReviewState, forge: Forge): Promise<{ change: string; since: Since } | undefined> {
		if (!state.since) return undefined;
		const change = await changeSince(input, state.since, forge);
		return change === undefined ? undefined : { change, since: state.since };
	}

	const steps: ReviewSteps = {
		initial: initialReviewState,
		account: (input) => ({
			agent: "review",
			repo: `${input.owner}/${input.repo}`,
			pullRequest: input.number,
			...(input.baseRef !== undefined && { baseRef: input.baseRef }),
		}),
		roles: (input) => ["lens", verifierRole(input.level)],

		async start(input, run) {
			const repo = { owner: input.owner, name: input.repo };
			const externalId = input.check ?? run.runName;
			const output = {
				title: "Review queued",
				summary: `Open Ship queued a Review of this commit at the ${levelName(input.level)} Review level.\n\n${payerLine(run.paidBy)}`,
			};
			await run.facts.setLevel(externalId, input.level);
			const found = await run.forge.findCheck(repo, input.headSha, externalId);
			// A re-run finds its Check completed, and writes it again from the start.
			const check =
				found === undefined
					? await run.forge.createCheck(repo, { name: REVIEW_CHECK_NAME, headSha: input.headSha, externalId, status: "queued", output })
					: found.status === "completed"
						? await run.forge.updateCheck(repo, found.id, { status: "queued", output })
						: found;
			return check.id;
		},

		async checkout(input, run) {
			let since: Since | null = null;
			if (input.reuse) {
				const pr = prOf(input);
				const diffHash = hashDiff(await run.forge.getPullRequestDiff(pr));
				const last = await run.facts.lastReview();
				if (last && (await unchangedSinceLastReview(run.forge, pr, last, input.headSha, diffHash))) {
					return { diffHash, reused: last, checkout: null, since: null };
				}
				since = await sinceLastReview(input, last, run.forge);
			}
			const name = createHash("sha256").update(run.runName).digest("hex").slice(0, 24);
			const folder = join(options.checkoutDir, name);
			const ready = `${folder}.ready`;
			if (!(await exists(ready))) {
				await rm(folder, { recursive: true, force: true });
				await mkdir(folder, { recursive: true });
				// A git op, not an op of the Forge External System: its value is a folder on this node.
				await forge.downloadCommit({ owner: input.owner, name: input.repo }, input.headSha, folder);
				await writeFile(ready, input.headSha);
			}
			return { diffHash: null, reused: null, checkout: name, since };
		},

		async instructions(input, run) {
			if (input.baseRef === undefined) return undefined;
			const repo = { owner: input.owner, name: input.repo };
			const diff = await run.forge.getPullRequestDiff({ repo, number: input.number });
			return readReviewInstructions(run.forge, repo, input.baseRef, diff);
		},

		async followUpPlan(input, run) {
			const threads = openFindingThreads(await run.forge.listReviewThreads(prOf(input)));
			const known: boolean[] = [];
			// A thread that a follow-up disproved is not asked about again until it gets a new comment.
			for (const thread of threads) known.push((await run.facts.disprovedComments(thread.id)) === thread.comments.length);
			return { found: threads.map(earlierFinding), comments: threads.map((t) => t.comments.length), known };
		},

		followUpAsk: (input, state, finding) => ({
			key: `follow-up/${finding.threadId}`,
			role: verifierRole(input.level),
			output: FOLLOW_UP_OUTPUT,
			...(checkoutOf(state) !== undefined && { checkout: checkoutOf(state) }),
			prompt: async (forge) => followUpPrompt(input, finding, await forge.getPullRequestDiff(prOf(input)), state.instructions),
		}),

		async followUpApply(input, plan, results, run) {
			const pr = prOf(input);
			// A follow-up that gives no status leaves the Finding open.
			const earlier = plan.found.map((finding, index) => ({
				...finding,
				status: plan.known[index] ? ("disproved" as const) : (results[index]?.value?.status ?? "open"),
			}));
			const fixed = earlier.filter((f) => f.status === "fixed").map((f) => f.threadId);
			// The record comes before the threads close: a step that runs again after a restart no longer sees the threads
			// it closed as open, so the Run keeps the thread IDs that it recorded.
			if (fixed.length > 0) await run.facts.recordResolved(fixed);
			for (const [index, finding] of earlier.entries()) {
				if (finding.status === "fixed") await run.forge.resolveReviewThread(pr, finding.threadId);
				if (finding.status === "disproved" && !plan.known[index]) await run.facts.recordDisproved(finding.threadId, plan.comments[index]!);
			}
			return earlier;
		},

		async findStart(input, state, run) {
			const pr = prOf(input);
			let checkId = state.checkId;
			if (checkId !== null) {
				const check = await run.forge.updateCheck(pr.repo, checkId, {
					status: "in_progress",
					output: {
						title: "Review in progress",
						summary: `Open Ship is reviewing this commit at the ${levelName(input.level)} Review level.\n\n${payerLine(run.paidBy)}`,
					},
				});
				checkId = check.id;
			}
			const diffHash = hashDiff(await run.forge.getPullRequestDiff(pr));
			// A Review that covers only the new change gives the Lenses that change to review. Without it, it is a full Review.
			const scope = await scopeOf(input, state, run.forge);
			return { checkId, diffHash, since: scope?.since ?? null };
		},

		lenses: (input) => LEVEL_LENSES[input.level],

		lensAsk: (input, state, lens) => ({
			key: `lens/${lens}`,
			role: "lens",
			output: LENS_OUTPUT,
			...(checkoutOf(state) !== undefined && { checkout: checkoutOf(state) }),
			prompt: async (forge) =>
				lensPrompt(input, await forge.getPullRequestDiff(prOf(input)), state.instructions, state.earlier, await scopeOf(input, state, forge)),
		}),

		async findMerge(input, state, reports, run) {
			const lenses = LEVEL_LENSES[input.level];
			const answered = reports.flatMap((report, index) => (report.value === undefined ? [] : [{ lens: lenses[index]!, findings: report.value.findings }]));
			if (answered.length === 0) {
				const lensErrors = [...new Set(reports.map((r) => r.error).filter((e) => e !== undefined))];
				return { verify: false, state: { candidates: null, findings: null, lensErrors } };
			}
			// A Review that covers only the new change drops the Nit and Pre-existing Candidate findings outside the lines of
			// that change. It keeps each Important one, as a full Review does.
			const scope = await scopeOf(input, state, run.forge);
			const changed = scope === undefined ? undefined : commentableLines(scope.change);
			const inScope = (c: Candidate) => changed === undefined || c.severity === "important" || (changed.get(c.path)?.has(c.line) ?? false);
			const candidates = mergeDuplicates(answered).filter(inScope);
			// With no Candidate finding, there is nothing to verify: go to post without a Spend check.
			if (candidates.length === 0) return { verify: false, state: { candidates, findings: [] } };
			return { verify: true, state: { candidates, findings: null } };
		},

		verifyAsks(input, state) {
			const candidates = state.candidates ?? [];
			const role = verifierRole(input.level);
			// Each verifier also sees the earlier Candidate findings of other Lenses near its own, and names the one that
			// describes the same problem, so that one problem gives one Finding.
			const nearby = candidates.map((_, index) => nearbyCandidates(candidates, index));
			// Quick verifies only Important Candidate findings; Standard and Deep verify all of them.
			return candidates.map((candidate, index) =>
				input.level === "quick" && candidate.severity !== "important"
					? undefined
					: {
							key: `verify/${index}`,
							role,
							output: VERDICT_OUTPUT,
							...(checkoutOf(state) !== undefined && { checkout: checkoutOf(state) }),
							prompt: async (forge: Forge) =>
								verifierPrompt(
									input,
									candidate,
									await forge.getPullRequestDiff(prOf(input)),
									state.instructions,
									state.earlier,
									nearby[index]!.map((n) => ({ number: n, candidate: candidates[n]! })),
								),
						},
			);
		},

		async verifyMerge(input, state, results, run) {
			const candidates = state.candidates ?? [];
			const diff = await run.forge.getPullRequestDiff(prOf(input));
			const nearby = candidates.map((_, index) => nearbyCandidates(candidates, index));
			const verdicts = results.map((result) => result?.value);
			// A verifier that gives no verdict did not disprove the Candidate finding, so it stays. Its error goes in the
			// Check. A Candidate finding that Quick does not verify has no subagent, so it has no error.
			const verifierErrors = [...new Set(results.map((result) => (result?.value === undefined ? result?.error : undefined)).filter((e) => e !== undefined))];
			const lines = commentableLines(diff);
			const kept = candidates.map((candidate, index): Finding | undefined => {
				const verdict = verdicts[index];
				if (verdict?.verdict === "disproved") return undefined;
				// A Finding that a reply disproved is not reported again; one whose thread is still open is not posted again.
				const earlier = matchEarlier(state.earlier, candidate);
				if (earlier?.status === "disproved") return undefined;
				return {
					path: candidate.path,
					line: candidate.line,
					severity: verdict?.severity ?? candidate.severity,
					body: candidate.body,
					inline: lines.get(candidate.path)?.has(candidate.line) ?? false,
					...(earlier !== undefined && { earlierThread: earlier.threadId }),
				};
			});
			// A verifier can name only a nearby Candidate finding that its prompt listed.
			const sameAs = verdicts.map((verdict, index) => {
				const named = verdict?.same_as;
				return named !== undefined && nearby[index]!.includes(named) ? named : undefined;
			});
			return { findings: sortFindings(mergeSameProblems(kept, sameAs)), verifierErrors };
		},

		async post(input, state, run) {
			const repo = { owner: input.owner, name: input.repo };
			const pr: PullRequestRef = { repo, number: input.number };
			const externalId = input.check ?? run.runName;
			if (state.reused) {
				const commit = shortSha(state.reused.headSha);
				const reusedRun = state.reused.runName;
				const stillOpenFindings = reusedRun === undefined ? [] : await openEarlierFindings(pr, { headSha: state.reused.headSha, runName: reusedRun }, [], run);
				const stillOpen = stillOpenFindings.some((f) => f.severity === "important") ? ", Important Findings still open" : "";
				await run.facts.recordAnswer(externalId, null);
				if (state.checkId !== null) {
					await completeCheck(run, repo, state.checkId, {
						title: `Same diff as ${commit}: earlier Review reused${stillOpen}`,
						summary: `The diff did not change since ${commit}, so Open Ship reused that Review.\n\n${state.reused.output.summary}`,
						...(state.reused.output.text !== undefined && { text: state.reused.output.text }),
					});
				}
				await options.onDone?.(pr, input.headSha, run.runName);
				return;
			}
			// Each Finding gets its ID here; a Finding that repeats the open thread of an earlier Review keeps that thread's ID.
			const findings =
				state.findings?.map((f) => ({
					...f,
					id: f.id ?? state.earlier?.find((e) => e.threadId === f.earlierThread)?.findingId ?? findingId(run.runName, f),
				})) ?? null;
			const carried = findings !== null && state.since ? await openEarlierFindings(pr, state.since, findings, run) : [];
			// The open Findings of the pull request: the Findings of this Review, and the open ones of earlier Reviews.
			const open = findings === null ? null : [...findings, ...carried];
			const scope = state.since ? [sinceNote(state.since.headSha, input.headSha), ...carriedNote(carried.length)] : [];
			const notes = [...scope, ...(state.instructions?.notes ?? []), ...resolvedNotes(state.earlier)];
			// The review goes out once: a Run that posted it before posts nothing. The marker finds a review that a stop cut
			// off before the Run recorded it.
			if (findings !== null && open !== null && !(await run.facts.posted())) {
				const marker = `<!-- open-ship-run: ${run.runName} -->`;
				const posted = (await run.forge.listReviews(pr)).some((r) => r.body.includes(marker));
				if (!posted) {
					await run.forge.postReview(pr, {
						commitId: input.headSha,
						body: `${reviewBody(findings, input.headSha, notes)}\n\n${marker}`,
						comments: findings
							.filter((f) => f.inline && f.earlierThread === undefined)
							.map((f) => ({ path: f.path, line: f.line, body: inlineComment(f) })),
					});
				}
				// The Steward reads the Findings that have no thread, so they are recorded before it hears of them.
				await run.facts.recordPosted(open);
			}
			if (findings?.some((f) => f.severity === "important")) {
				await options.onImportantFindings?.(pr, `${run.runName}/important-findings`);
			}
			// The completed Check is the last write, so a Review whose Check completed has nothing left to do.
			const errors = findings === null ? state.lensErrors : state.verifierErrors;
			const output = checkOutput(open, input.headSha, notes, payerLine(run.paidBy), errors);
			if (findings !== null) await options.onReviewed?.(run.runName, `${input.owner}/${input.repo}`, input.level);
			let last: LastReview | null = null;
			if (findings !== null && state.diffHash !== null) {
				const importantThreads = importantThreadIds(await run.forge.listReviewThreads(pr));
				last = { headSha: input.headSha, diffHash: state.diffHash, output, runName: run.runName, level: input.level, importantThreads };
			}
			await removeCheckout(state);
			if (findings !== null) await run.facts.recordAnswer(externalId, last);
			if (state.checkId !== null) await completeCheck(run, repo, state.checkId, output);
			await options.onDone?.(pr, input.headSha, run.runName);
		},

		async stop(input, state, run, stop) {
			const repo = { owner: input.owner, name: input.repo };
			const pr: PullRequestRef = { repo, number: input.number };
			const marker = `<!-- open-ship-run: ${run.runName} spend -->`;
			if (!(await run.forge.listComments(pr)).some((c) => c.body.includes(marker))) {
				await run.forge.postComment(pr, `**Open Ship** ${stopVerb(stop)} this Review: ${stop.message}\n\n${marker}`);
			}
			await removeCheckout(state);
			if (state.checkId !== null) {
				await completeCheck(run, repo, state.checkId, {
					title: stop.title,
					summary: `Open Ship ${stopVerb(stop)} this Review: ${stop.message}\n\n${payerLine(run.paidBy)}`,
				});
			}
			await options.onDone?.(pr, input.headSha, run.runName);
		},

		// The Review Check never fails, so a Review that a Forge error ends completes it neutral and says why.
		async fail(input, state, run, error) {
			const repo = { owner: input.owner, name: input.repo };
			const externalId = input.check ?? run.runName;
			await removeCheckout(state);
			const output = {
				title: `Review did not finish: ${error}`,
				summary: `Open Ship could not finish this Review: ${error}\n\nComment \`@open-ship review\` or re-run this Check to start it again.\n\n${payerLine(run.paidBy)}`,
			};
			await run.facts.setLevel(externalId, input.level);
			const checkId = state.checkId ?? (await run.forge.findCheck(repo, input.headSha, externalId))?.id;
			if (checkId !== undefined) await completeCheck(run, repo, checkId, output);
			else if (!(await run.facts.checkCompleted())) {
				await run.facts.finish();
				await run.forge.createCheck(repo, {
					name: REVIEW_CHECK_NAME,
					headSha: input.headSha,
					externalId,
					status: "completed",
					conclusion: "neutral",
					output,
				});
				await run.facts.recordCheckCompleted();
			}
			await options.onDone?.({ repo, number: input.number }, input.headSha, run.runName);
		},
	};

	return {
		steps,
		async start(request, spendStopped) {
			const { repo, pullRequest: pr } = request;
			const input: ReviewInput = {
				owner: repo.owner,
				repo: repo.name,
				number: pr.number,
				title: pr.title,
				body: pr.body,
				headSha: pr.headSha,
				baseRef: pr.baseRef,
				level: request.level ?? options.level,
				reuse: request.trigger === "automatic",
				...(request.check !== undefined && { check: request.check }),
			};
			// A Review that Reuse answers costs nothing, so no Spend limit stops it.
			const free = spendStopped !== undefined && (await reusable(forge, options.starter, request));
			return options.starter.start({
				...(spendStopped && !free && { spendStopped }),
				name: reviewRunName(repo, pr.number, pr.headSha),
				requestId: `${request.deliveryId}/review`,
				again: request.trigger === "command" ? "when-idle" : "never",
				...(request.payer !== undefined && { payer: request.payer }),
				roles: steps.roles(input),
				input,
			});
		},
		async skip(request, stop) {
			const { repo, pullRequest: pr } = request;
			const ref: PullRequestRef = { repo, number: pr.number };
			await postSpendNotice(forge, ref, "review", pr.headSha, stop);
			const externalId = `${reviewRunName(repo, pr.number, pr.headSha)}${SKIPPED_SUFFIX}`;
			const output = {
				title: SKIPPED_REVIEW_TITLE,
				summary: `Open Ship did not start this Review: ${stop.message}\n\nComment \`@open-ship review\` to ask again when more Spend is left.`,
			};
			const check = await forge.findCheck(repo, pr.headSha, externalId);
			if (check) await forge.updateCheck(repo, check.id, { status: "completed", conclusion: "neutral", output });
			else {
				await forge.createCheck(repo, {
					name: REVIEW_CHECK_NAME,
					headSha: pr.headSha,
					externalId,
					status: "completed",
					conclusion: "neutral",
					output,
				});
			}
		},
	};

	/**
	 * The diff from the head commit of the last Review to this one; `undefined` when it is gone or empty, or when a
	 * commit between the two is a merge commit, as a merge of the base branch: its diff holds code of another branch.
	 */
	async function changeSince(input: ReviewInput, since: Since, forge: Forge): Promise<string | undefined> {
		const change = await forge.getCommitDiff({ owner: input.owner, name: input.repo }, since.headSha, input.headSha);
		return change?.linear && change.diff.trim() ? change.diff : undefined;
	}
}

/** Whether the `checkout` step would reuse the last Review of the pull request: an automatic Review of an unchanged diff. */
async function reusable(forge: Forge, starter: ReviewStarter, request: ReviewRequest): Promise<boolean> {
	if (request.trigger !== "automatic") return false;
	const pr: PullRequestRef = { repo: request.repo, number: request.pullRequest.number };
	const last = await starter.lastReview(pr);
	if (!last || last.headSha === request.pullRequest.headSha) return false;
	return unchangedSinceLastReview(forge, pr, last, request.pullRequest.headSha, hashDiff(await forge.getPullRequestDiff(pr)));
}

/**
 * Whether an automatic Review of `headSha` reuses the last Review: the diff did not change, and no Important thread
 * of an Open Ship Review that was open when the last Review completed is resolved now.
 */
async function unchangedSinceLastReview(forge: Forge, pr: PullRequestRef, last: LastReview, headSha: string, diffHash: string): Promise<boolean> {
	if (last.headSha === headSha || last.diffHash !== diffHash) return false;
	if (!last.importantThreads?.length) return true;
	const ids = new Set(last.importantThreads);
	return !(await forge.listReviewThreads(pr)).some((t) => t.resolved && ids.has(t.id));
}

/** The IDs of the open threads of Important Findings that Open Ship's Reviews started. */
function importantThreadIds(threads: readonly ReviewThread[]): string[] {
	return openFindingThreads(threads)
		.filter((t) => parseFindingComment(t.comments[0]!.body)?.severity === "important")
		.map((t) => t.id);
}

/**
 * A hash of what the diff changes. Index lines and hunk line numbers are left out, so an empty commit or a clean
 * rebase gives the same hash.
 */
function hashDiff(diff: string): string {
	const lines = diff
		.split("\n")
		.filter((line) => !line.startsWith("index "))
		.map((line) => (line.startsWith("@@") ? line.replace(/^@@ [^@]* @@/, "@@") : line));
	return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function levelName(level: ReviewLevel): string {
	return level[0]!.toUpperCase() + level.slice(1);
}


/** The note that says which commits a Review that covers only the new change read. */
function sinceNote(base: string, head: string): string {
	return `This Review covered only the change from ${shortSha(base)} to ${shortSha(head)}, the commits since the last Review. Comment \`@open-ship review\` for a Review of the whole pull request.`;
}

function carriedNote(n: number): string[] {
	if (n === 0) return [];
	return [n === 1 ? "The counts include 1 open Finding of an earlier Review." : `The counts include ${n} open Findings of earlier Reviews.`];
}

/** `scope`: for a Review that covers only the new change, that change and the last Review it builds on. */
function lensPrompt(
	input: ReviewInput,
	diff: string,
	instructions: ReviewInstructions | null | undefined,
	earlier: readonly EarlierFinding[] | null | undefined,
	scope?: { change: string; since: Since },
): string {
	const diffText = scope
		? [
				`\nDiff to review: the change from ${shortSha(scope.since.headSha)} to ${shortSha(input.headSha)}, the commits since the last Review. Report Nit and Pre-existing Findings only on lines of this change. Report an Important Finding on any line.\n\`\`\`diff\n${scope.change}\n\`\`\``,
				`\nThe whole pull request diff, as context only:\n\`\`\`diff\n${diff}\n\`\`\``,
			].join("\n")
		: `\nDiff:\n\`\`\`diff\n${diff}\n\`\`\``;
	return [
		`Review pull request #${input.number}: ${input.title}`,
		input.body ? `\nDescription:\n${input.body}` : "",
		diffText,
		instructionsPrompt(instructions),
		earlierFindingsPrompt(earlier),
	].join("\n");
}

function followUpPrompt(
	input: ReviewInput,
	finding: EarlierFinding,
	diff: string,
	instructions: ReviewInstructions | null | undefined,
): string {
	const section = fileDiff(diff, finding.path);
	return [
		`Pull request #${input.number}: ${input.title}`,
		`\n${followUpFindingPrompt(finding)}`,
		section
			? `\nDiff of ${finding.path} now:\n\`\`\`diff\n${section}\n\`\`\``
			: `\nThe diff no longer changes ${finding.path}.`,
		instructionsPrompt(instructions),
	].join("\n");
}

function verifierPrompt(
	input: ReviewInput,
	candidate: Candidate,
	diff: string,
	instructions: ReviewInstructions | null | undefined,
	earlier: readonly EarlierFinding[] | null | undefined,
	nearby: readonly { number: number; candidate: Candidate }[] = [],
): string {
	const { path, line, severity, body } = candidate;
	const section = fileDiff(diff, path);
	const listed = nearby.map((n) => ({ number: n.number, path: n.candidate.path, line: n.candidate.line, severity: n.candidate.severity, body: n.candidate.body }));
	return [
		`Pull request #${input.number}: ${input.title}`,
		`\nCandidate finding:\n\`\`\`json\n${JSON.stringify({ path, line, severity, body }, null, 2)}\n\`\`\``,
		listed.length === 0
			? ""
			: `\nNearby Candidate findings of other Lenses:\n\`\`\`json\n${JSON.stringify(listed, null, 2)}\n\`\`\``,
		section ? `\nDiff of ${path}:\n\`\`\`diff\n${section}\n\`\`\`` : `\nThe diff does not change ${path}.`,
		instructionsPrompt(instructions),
		earlierFindingsPrompt(earlier),
	].join("\n");
}

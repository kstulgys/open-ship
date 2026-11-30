// The Review engine. A Review has four steps. Find: the Lenses of the Review level run in parallel as subagents,
// each with the diff and a read-only checkout of the head commit. Verify: a verifier subagent tries to disprove each
// Candidate finding. Rank: Findings get their final Severity and an order. Post: inline comments, a summary in the
// review body, and an "Open Ship Review" Check that always ends neutral.
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
	defineAgentOutput,
	defineWorkflow,
	type DurableRuntime,
	type Json,
	type StartRunResult,
	stopVerb,
} from "../durable/durable.ts";
import { type Forge, type PullRequestRef, type RepoRef, type ReviewThread, shortSha } from "../forge/forge.ts";
import type { PullRequestInfo } from "../forge/webhooks.ts";
import { mappedRole, type ModelRoleName, type ReviewLevel } from "../instance-config/instance-config.ts";
import { payerLine } from "../models/models.ts";
import { type SpendStop, spendMarker } from "../spend/spend.ts";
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
	SEVERITIES,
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
import { FOLLOW_UP_INSTRUCTIONS, LEVEL_LENSES, lensInstructions, VERIFIER_INSTRUCTIONS } from "./lenses.ts";

export const REVIEW_CHECK_NAME = "Open Ship Review";
/** The title of the Review Check when the Spend left under a limit cannot pay for one Review. */
export const SKIPPED_REVIEW_TITLE = "Skipped: Spend left is below the cost of one Review";
/** The end of the external ID of the Skipped Check: the external ID of the Review Check of the head commit, then this. */
export const SKIPPED_SUFFIX = "/skipped";

export type { Finding, Severity } from "./findings.ts";

const LensFindings = defineAgentOutput<{ findings: LensFinding[] }>({
	name: "submit_findings",
	description:
		"Submit every Candidate finding of this Lens, then stop. Call it exactly once, at the end. Submit an empty list when you find nothing.",
	parameters: obj({
		findings: arr(
			obj({
				path: str({ description: "File path relative to the repository root" }),
				line: int({ description: "Line number in the new version of the file" }),
				severity: oneOf(SEVERITIES, { description: "important, nit or pre_existing" }),
				body: str({ description: "What the problem is, what triggers it, and how to fix it, in a few sentences" }),
			}),
		),
	}),
});

type FollowUp = { status: FollowUpStatus; reason: string };

const FollowUpOutput = defineAgentOutput<FollowUp>({
	name: "submit_follow_up",
	description: "Submit what happened to the earlier Finding, then stop. Call it exactly once.",
	parameters: obj({
		status: oneOf(["fixed", "disproved", "open"] as const, {
			description: "fixed, disproved (by a reply or the code) or open",
		}),
		reason: str({ description: "One sentence that says why" }),
	}),
});

/** `same_as`: the number of a nearby Candidate finding of another Lens that describes the same problem. */
type Verdict = { verdict: "confirmed" | "disproved"; severity: Severity; reason: string; same_as?: number };

const VerifierVerdict = defineAgentOutput<Verdict>({
	name: "submit_verdict",
	description: "Submit your verdict on the Candidate finding, then stop. Call it exactly once.",
	parameters: obj({
		verdict: oneOf(["confirmed", "disproved"] as const, {
			description: "disproved when the code shows the finding is wrong; otherwise confirmed",
		}),
		severity: oneOf(SEVERITIES, { description: "important, nit or pre_existing" }),
		reason: str({ description: "One sentence that says why" }),
		same_as: opt(
			int({ description: "The number of a nearby Candidate finding that describes the same problem. Leave it out when none does" }),
		),
	}),
});

type ReviewInput = {
	owner: string;
	repo: string;
	number: number;
	title: string;
	body: string;
	headSha: string;
	/** The base branch, where the Review instructions and the Repo config with the Spend limits are read. Runs started before it existed have none. */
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

/**
 * The last Review of a pull request that ran its Lenses and has a result, kept as a record. Records from before
 * `runName` and `level` existed give no base for a later Review that covers only the new change.
 */
type LastReview = {
	headSha: string;
	diffHash: string;
	output: CheckText;
	runName?: string;
	level?: ReviewLevel;
	/**
	 * The IDs of the open Important Finding threads of the pull request when the Review completed. When a thread of
	 * this list is resolved, an unchanged diff does not reuse the Review. Records from before this list reuse as before.
	 */
	importantThreads?: string[];
};

/** The last Review that a later automatic Review builds on: its head commit and its Run name. */
type Since = { headSha: string; runName: string };

type ReviewState = {
	checkId: number | null;
	/**
	 * The checkout folder, relative to the checkout folder of the Instance, so that a data folder restored to another
	 * path keeps working. Runs that started before keep an absolute path.
	 */
	checkout: string | null;
	/** `null` until the find step ends, and after it when no Lens gave a result. */
	candidates: Candidate[] | null;
	/** `null` when the Review has no result. */
	findings: Finding[] | null;
	diffHash: string | null;
	reused: LastReview | null;
	/**
	 * Set when this Review covers only the change since the last Review: the Lenses review the diff from that Review's
	 * head commit to this one. `null` or missing for a full Review.
	 */
	since?: Since | null;
	/** The Review instructions from the base branch; missing in Runs that started before they existed. */
	instructions?: ReviewInstructions | null;
	/** The Findings of earlier Reviews whose threads were open, with their follow-up status. */
	earlier?: EarlierFinding[] | null;
	/** Why the Lenses gave no result, such as a model error, when no Lens gave one. */
	lensErrors?: string[];
	/** Why verifiers gave no verdict, such as a model error; the Candidate findings they did not verify stay. */
	verifierErrors?: string[];
};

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

export interface ReviewEngineOptions {
	/** Folder for the read-only checkouts of head commits. Each Review removes its own when it ends. */
	readonly checkoutDir: string;
	/** The Review level when a request names none. */
	readonly level: ReviewLevel;
	/** The Model roles the Instance config maps. The verifier roles fall back to the next one that is mapped. */
	readonly roles: ReadonlySet<ModelRoleName>;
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

export interface ReviewEngine {
	readonly workflows: readonly ReturnType<typeof defineWorkflow<any, any>>[];
	readonly outputs: readonly (typeof LensFindings | typeof VerifierVerdict | typeof FollowUpOutput)[];
	/** Start a Review. `spendStopped`: the Spend check before the start, as `DurableRuntime.startRun` takes it. */
	start(runtime: DurableRuntime, request: ReviewRequest, spendStopped?: () => Promise<boolean>): Promise<StartRunResult>;
	/**
	 * Skip a Review that the Spend left cannot pay for: complete a Review Check of the head commit as neutral and post
	 * one comment per head commit that names the limit. The Check has no Severity line, so `open-ship/code_review` has
	 * no result. It has its own external ID, so it never replaces the Check of a Review that ran.
	 */
	skip(request: ReviewRequest, stop: SpendStop): Promise<void>;
}

export function reviewRunName(repo: RepoRef, number: number, headSha: string): string {
	return `${repo.owner}/${repo.name}#${number}/review/${headSha}`;
}

/**
 * The record that holds when the Review that last wrote the Review Check with this external ID completed with a result,
 * in epoch milliseconds: the time of the `open-ship/code_review` answer, for `max_age`.
 */
export function reviewAnsweredKey(externalId: string): string {
	return `${externalId}/answered-at`;
}

/** The record that holds the Review level of the Review that last wrote the Review Check with this external ID. */
export function reviewLevelKey(externalId: string): string {
	return `${externalId}/level`;
}

export function createReviewEngine(forge: Forge, options: ReviewEngineOptions): ReviewEngine {
	function verifierRole(level: ReviewLevel): ModelRoleName {
		return mappedRole(options.roles, level === "deep" ? "deep_verifier" : "verifier");
	}

	/** The checkout folder of a Review, from its Run state; `undefined` when it has none. */
	function checkoutOf(state: ReviewState): string | undefined {
		return state.checkout === null ? undefined : resolve(options.checkoutDir, state.checkout);
	}

	async function removeCheckout(state: ReviewState): Promise<void> {
		const folder = checkoutOf(state);
		if (folder === undefined) return;
		await rm(folder, { recursive: true, force: true });
		await rm(`${folder}.ready`, { force: true });
	}

	/**
	 * The last Review that an automatic Review can build on: one at the same Review level whose head commit is an
	 * ancestor of the new head commit, with a change between them and no merge commit. `null` gives a full Review.
	 */
	async function sinceLastReview(input: ReviewInput, last: LastReview | null): Promise<Since | null> {
		if (!last || last.runName === undefined || last.level !== input.level || last.headSha === input.headSha) return null;
		const since: Since = { headSha: last.headSha, runName: last.runName };
		return (await changeSince(input, since)) === undefined ? null : since;
	}

	/**
	 * The diff from the head commit of the last Review to this one; `undefined` when it is gone or empty, or when a
	 * commit between the two is a merge commit, as a merge of the base branch: its diff holds code of another branch.
	 */
	async function changeSince(input: ReviewInput, since: Since): Promise<string | undefined> {
		const change = await forge.getCommitDiff({ owner: input.owner, name: input.repo }, since.headSha, input.headSha);
		return change?.linear && change.diff.trim() ? change.diff : undefined;
	}

	/**
	 * The Findings of the last Review that are still open and that this Review did not report again: a Finding whose
	 * thread is open, or one with no thread. A Review that covers only the new change counts them too.
	 */
	async function openEarlierFindings(
		pr: PullRequestRef,
		since: Since,
		findings: readonly Finding[],
		readRecord: (key: string) => Promise<Json | null>,
	): Promise<Finding[]> {
		const recorded = await readRecord(reviewFindingsKey(since.runName));
		if (!Array.isArray(recorded)) return [];
		const resolved = new Map<string, boolean>();
		for (const thread of await forge.listReviewThreads(pr)) {
			const first = thread.comments[0];
			const id = first?.mine ? parseFindingComment(first.body)?.id : undefined;
			if (id !== undefined) resolved.set(id, thread.resolved);
		}
		const reported = new Set(findings.map((f) => f.id));
		return (recorded as unknown as Finding[]).filter((f) => f.id !== undefined && !reported.has(f.id) && resolved.get(f.id) !== true);
	}

	const review = defineWorkflow<ReviewInput, ReviewState>({
		name: "openship.review",
		version: 2,
		start: "start",
		initial: () => ({
			checkId: null,
			checkout: null,
			candidates: null,
			findings: null,
			diffHash: null,
			reused: null,
			instructions: null,
			earlier: null,
		}),
		spend: {
			account: (input) => ({
				agent: "review",
				repo: `${input.owner}/${input.repo}`,
				pullRequest: input.number,
				...(input.baseRef !== undefined && { baseRef: input.baseRef }),
			}),
			roles: (input) => ["lens", verifierRole(input.level)],
			free: ["start", "checkout", "instructions", "post"],
			async stop(input, state, run, stop) {
				const repo = { owner: input.owner, name: input.repo };
				const pr: PullRequestRef = { repo, number: input.number };
				const marker = `<!-- open-ship-run: ${run.runName} spend -->`;
				if (!(await forge.listComments(pr)).some((c) => c.body.includes(marker))) {
					await forge.postComment(pr, `**Open Ship** ${stopVerb(stop)} this Review: ${stop.message}\n\n${marker}`);
				}
				await removeCheckout(state);
				if (state.checkId !== null) {
					await forge.updateCheck(repo, state.checkId, {
						status: "completed",
						conclusion: "neutral",
						output: { title: stop.title, summary: `Open Ship ${stopVerb(stop)} this Review: ${stop.message}\n\n${payerLine(run.paidBy)}` },
					});
				}
				await options.onDone?.(pr, input.headSha, run.runName);
			},
		},
		// The Review Check never fails, so a Review that a Forge error ends completes it neutral and says why.
		async fail(input, state, run, error) {
			const repo = { owner: input.owner, name: input.repo };
			await removeCheckout(state);
			const output = {
				title: `Review did not finish: ${errorText(error)}`,
				summary: `Open Ship could not finish this Review: ${errorText(error)}\n\nComment \`@open-ship review\` or re-run this Check to start it again.\n\n${payerLine(run.paidBy)}`,
			};
			await run.writeRecord(reviewLevelKey(input.check ?? run.runName), input.level);
			const checkId = state.checkId ?? (await forge.findCheck(repo, input.headSha, input.check ?? run.runName))?.id;
			if (checkId !== undefined) await forge.updateCheck(repo, checkId, { status: "completed", conclusion: "neutral", output });
			else {
				await forge.createCheck(repo, {
					name: REVIEW_CHECK_NAME,
					headSha: input.headSha,
					externalId: input.check ?? run.runName,
					status: "completed",
					conclusion: "neutral",
					output,
				});
			}
			await options.onDone?.({ repo, number: input.number }, input.headSha, run.runName);
		},
		steps: {
			async start(input, state, run) {
				const repo = { owner: input.owner, name: input.repo };
				const externalId = input.check ?? run.runName;
				const output = {
					title: "Review queued",
					summary: `Open Ship queued a Review of this commit at the ${levelName(input.level)} Review level.\n\n${payerLine(run.paidBy)}`,
				};
				await run.writeRecord(reviewLevelKey(externalId), input.level);
				const found = await forge.findCheck(repo, input.headSha, externalId);
				// A re-run finds its Check completed, and writes it again from the start.
				const check =
					found === undefined
						? await forge.createCheck(repo, { name: REVIEW_CHECK_NAME, headSha: input.headSha, externalId, status: "queued", output })
						: found.status === "completed"
							? await forge.updateCheck(repo, found.id, { status: "queued", output })
							: found;
				return { next: "checkout", state: { ...state, checkId: check.id } };
			},

			async checkout(input, state, run) {
				let since: Since | null = null;
				if (input.reuse) {
					const pr: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
					const diffHash = hashDiff(await forge.getPullRequestDiff(pr));
					const last = (await run.readRecord(lastReviewKey(pr))) as LastReview | null;
					if (last && (await unchangedSinceLastReview(forge, pr, last, input.headSha, diffHash))) {
						return { next: "post", state: { ...state, diffHash, reused: last } };
					}
					since = await sinceLastReview(input, last);
				}
				const name = createHash("sha256").update(run.runName).digest("hex").slice(0, 24);
				const folder = join(options.checkoutDir, name);
				const ready = `${folder}.ready`;
				if (!(await exists(ready))) {
					await rm(folder, { recursive: true, force: true });
					await mkdir(folder, { recursive: true });
					await forge.downloadCommit({ owner: input.owner, name: input.repo }, input.headSha, folder);
					await writeFile(ready, input.headSha);
				}
				return { next: "instructions", state: { ...state, checkout: name, since } };
			},

			async instructions(input, state) {
				if (input.baseRef === undefined) return { next: "find", state };
				const repo = { owner: input.owner, name: input.repo };
				const diff = await forge.getPullRequestDiff({ repo, number: input.number });
				const instructions = await readReviewInstructions(forge, repo, input.baseRef, diff);
				return { next: "followUp", state: { ...state, instructions } };
			},

			async followUp(input, state, run) {
				const pr: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
				const threads = openFindingThreads(await forge.listReviewThreads(pr));
				if (threads.length === 0) return { next: "find", state: { ...state, earlier: [] } };
				const diff = await forge.getPullRequestDiff(pr);
				const role = verifierRole(input.level);
				const found = threads.map(earlierFinding);
				const results = await Promise.all(
					threads.map(async (thread, index) => {
						// A thread that a follow-up disproved is not asked about again until it gets a new comment.
						const known = (await run.readRecord(disprovedKey(pr, thread.id))) as Disproved | null;
						if (known?.comments === thread.comments.length) return { status: "disproved" as const };
						const finding = found[index]!;
						return run.agent(`follow-up/${finding.threadId}`, {
							role,
							instructions: FOLLOW_UP_INSTRUCTIONS,
							prompt: followUpPrompt(input, finding, diff, state.instructions),
							output: FollowUpOutput,
							checkout: checkoutOf(state),
							maxTurns: 30,
						});
					}),
				);
				// A follow-up that gives no status leaves the Finding open.
				const earlier = found.map((finding, index) => ({ ...finding, status: results[index]?.status ?? "open" }));
				const fixed = earlier.filter((f) => f.status === "fixed").map((f) => f.threadId);
				if (fixed.length > 0) {
					// The record comes before the threads close: a step that runs again after a restart no longer sees the
					// threads it closed as open, so it keeps the thread IDs that the record has.
					const before = await run.readRecord(reviewResolvedKey(run.runName));
					const kept = Array.isArray(before) ? before.filter((id): id is string => typeof id === "string") : [];
					await run.writeRecord(reviewResolvedKey(run.runName), [...new Set([...kept, ...fixed])]);
				}
				for (const [index, finding] of earlier.entries()) {
					if (finding.status === "fixed") await forge.resolveReviewThread(pr, finding.threadId);
					if (finding.status === "disproved") {
						const disproved: Disproved = { comments: threads[index]!.comments.length };
						await run.writeRecord(disprovedKey(pr, finding.threadId), disproved);
					}
				}
				return { next: "find", state: { ...state, earlier } };
			},

			async find(input, state, run) {
				const pr: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
				let checkId = state.checkId;
				if (checkId !== null) {
					const check = await forge.updateCheck(pr.repo, checkId, {
						status: "in_progress",
						output: {
							title: "Review in progress",
							summary: `Open Ship is reviewing this commit at the ${levelName(input.level)} Review level.\n\n${payerLine(run.paidBy)}`,
						},
					});
					checkId = check.id;
				}
				const diff = await forge.getPullRequestDiff(pr);
				const diffHash = hashDiff(diff);
				// A Review that covers only the new change gives the Lenses that change to review. Without it, it is a full Review.
				const change = state.since ? await changeSince(input, state.since) : undefined;
				const since = change === undefined ? null : (state.since ?? null);
				const scope = change !== undefined && since !== null ? { change, since } : undefined;
				const reports = await Promise.all(
					LEVEL_LENSES[input.level].map(async (lens) => {
						const result = await run.agent(`lens/${lens}`, {
							role: "lens",
							instructions: lensInstructions(lens),
							prompt: lensPrompt(input, diff, state.instructions, state.earlier, scope),
							output: LensFindings,
							checkout: checkoutOf(state),
							maxTurns: 40,
						});
						return result ? { lens, findings: result.findings } : undefined;
					}),
				);
				const answered = reports.filter((r) => r !== undefined);
				if (answered.length === 0) {
					const errors = await Promise.all(LEVEL_LENSES[input.level].map((lens) => run.agentError(`lens/${lens}`)));
					const lensErrors = [...new Set(errors.filter((e) => e !== undefined))];
					return { next: "post", state: { ...state, checkId, diffHash, since, candidates: null, findings: null, lensErrors } };
				}
				// A Review that covers only the new change drops the Nit and Pre-existing Candidate findings outside the lines of
				// that change. It keeps each Important one, as a full Review does.
				const changed = change === undefined ? undefined : commentableLines(change);
				const inScope = (c: Candidate) => changed === undefined || c.severity === "important" || (changed.get(c.path)?.has(c.line) ?? false);
				const candidates = mergeDuplicates(answered).filter(inScope);
				// With no Candidate finding, there is nothing to verify: go to post without a Spend check.
				if (candidates.length === 0) return { next: "post", state: { ...state, checkId, diffHash, since, candidates, findings: [] } };
				return { next: "verify", state: { ...state, checkId, diffHash, since, candidates } };
			},

			async verify(input, state, run) {
				const candidates = state.candidates ?? [];
				const pr: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
				const diff = await forge.getPullRequestDiff(pr);
				const role = verifierRole(input.level);
				// Each verifier also sees the earlier Candidate findings of other Lenses near its own, and names the one that
				// describes the same problem, so that one problem gives one Finding.
				const nearby = candidates.map((_, index) => nearbyCandidates(candidates, index));
				// Quick verifies only Important Candidate findings; Standard and Deep verify all of them.
				const verdicts = await Promise.all(
					candidates.map((candidate, index) =>
						input.level === "quick" && candidate.severity !== "important"
							? undefined
							: run.agent(`verify/${index}`, {
									role,
									instructions: VERIFIER_INSTRUCTIONS,
									prompt: verifierPrompt(input, candidate, diff, state.instructions, state.earlier, nearby[index]!.map((n) => ({ number: n, candidate: candidates[n]! }))),
									output: VerifierVerdict,
									checkout: checkoutOf(state),
									maxTurns: 30,
								}),
					),
				);
				// A verifier that gives no verdict did not disprove the Candidate finding, so it stays. Its error goes in the Check.
				const errors = await Promise.all(
					// A Candidate finding that Quick does not verify has no subagent, so it has no error.
					verdicts.map((verdict, index) => (verdict === undefined ? run.agentError(`verify/${index}`) : undefined)),
				);
				const verifierErrors = [...new Set(errors.filter((e) => e !== undefined))];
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
				return { next: "post", state: { ...state, findings: sortFindings(mergeSameProblems(kept, sameAs)), verifierErrors } };
			},

			async post(input, state, run) {
				const repo = { owner: input.owner, name: input.repo };
				const pr: PullRequestRef = { repo, number: input.number };
				if (state.reused) {
					const commit = shortSha(state.reused.headSha);
					const reusedRun = state.reused.runName;
					const stillOpenFindings = reusedRun === undefined ? [] : await openEarlierFindings(pr, { headSha: state.reused.headSha, runName: reusedRun }, [], (key) => run.readRecord(key));
					const stillOpen = stillOpenFindings.some((f) => f.severity === "important") ? ", Important Findings still open" : "";
					await run.writeRecord(reviewAnsweredKey(input.check ?? run.runName), run.now());
					if (state.checkId !== null) {
						await forge.updateCheck(repo, state.checkId, {
							status: "completed",
							conclusion: "neutral",
							output: {
								title: `Same diff as ${commit}: earlier Review reused${stillOpen}`,
								summary: `The diff did not change since ${commit}, so Open Ship reused that Review.\n\n${state.reused.output.summary}`,
								...(state.reused.output.text !== undefined && { text: state.reused.output.text }),
							},
						});
					}
					await options.onDone?.(pr, input.headSha, run.runName);
					return { done: true };
				}
				// Each Finding gets its ID here; a Finding that repeats the open thread of an earlier Review keeps that thread's ID.
				const findings =
					state.findings?.map((f) => ({
						...f,
						id: f.id ?? state.earlier?.find((e) => e.threadId === f.earlierThread)?.findingId ?? findingId(run.runName, f),
					})) ?? null;
				const carried = findings !== null && state.since ? await openEarlierFindings(pr, state.since, findings, (key) => run.readRecord(key)) : [];
				// The open Findings of the pull request: the Findings of this Review, and the open ones of earlier Reviews.
				const open = findings === null ? null : [...findings, ...carried];
				const scope = state.since ? [sinceNote(state.since.headSha, input.headSha), ...carriedNote(carried.length)] : [];
				const notes = [...scope, ...(state.instructions?.notes ?? []), ...resolvedNotes(state.earlier)];
				if (findings !== null) {
					const marker = `<!-- open-ship-run: ${run.runName} -->`;
					const posted = (await forge.listReviews(pr)).some((r) => r.body.includes(marker));
					if (!posted) {
						await forge.postReview(pr, {
							commitId: input.headSha,
							body: `${reviewBody(findings, input.headSha, notes)}\n\n${marker}`,
							comments: findings
								.filter((f) => f.inline && f.earlierThread === undefined)
								.map((f) => ({ path: f.path, line: f.line, body: inlineComment(f) })),
						});
					}
				}
				// The Steward reads the record for the Important Findings that have no thread, so it is written first.
				if (open !== null) {
					await run.writeRecord(reviewFindingsKey(run.runName), open as unknown as Json);
					await run.writeRecord(newestReviewKey(repo, input.number, input.headSha), run.runName);
				}
				if (findings?.some((f) => f.severity === "important")) {
					await options.onImportantFindings?.(pr, `${run.runName}/important-findings`);
				}
				// The completed Check is the last write, so a Review whose Check completed has nothing left to do.
				const errors = findings === null ? state.lensErrors : state.verifierErrors;
				const output = checkOutput(open, input.headSha, notes, payerLine(run.paidBy), errors);
				if (findings !== null) await options.onReviewed?.(run.runName, `${input.owner}/${input.repo}`, input.level);
				if (findings !== null && state.diffHash !== null) {
					const importantThreads = importantThreadIds(await forge.listReviewThreads(pr));
					const last: LastReview = { headSha: input.headSha, diffHash: state.diffHash, output, runName: run.runName, level: input.level, importantThreads };
					await run.writeRecord(lastReviewKey(pr), last);
				}
				await removeCheckout(state);
				if (findings !== null) await run.writeRecord(reviewAnsweredKey(input.check ?? run.runName), run.now());
				if (state.checkId !== null) {
					await forge.updateCheck(repo, state.checkId, { status: "completed", conclusion: "neutral", output });
				}
				await options.onDone?.(pr, input.headSha, run.runName);
				return { done: true };
			},
		},
	});

	return {
		workflows: [review],
		outputs: [LensFindings, VerifierVerdict, FollowUpOutput],
		async start(runtime, request, spendStopped) {
			const { repo, pullRequest: pr } = request;
			// A Review that Reuse answers costs nothing, so no Spend limit stops it.
			const free = spendStopped !== undefined && (await reusable(forge, runtime, request));
			return runtime.startRun(review, {
				...(spendStopped && !free && { spendStopped }),
				name: reviewRunName(repo, pr.number, pr.headSha),
				requestId: `${request.deliveryId}/review`,
				again: request.trigger === "command" ? "when-idle" : "never",
				...(request.payer !== undefined && { payer: request.payer }),
				input: {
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
				},
			});
		},
		async skip(request, stop) {
			const { repo, pullRequest: pr } = request;
			const ref: PullRequestRef = { repo, number: pr.number };
			const marker = spendMarker("review", pr.headSha);
			if (!(await forge.listComments(ref)).some((c) => c.body.includes(marker))) {
				await forge.postComment(ref, `**Open Ship** did not start a Review: ${stop.message}\n\n${marker}`);
			}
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
}

/** The record that holds the Findings a Review posted, for the dashboard. */
export function reviewFindingsKey(runName: string): string {
	return `${runName}/findings`;
}

/** The record that holds the IDs of the Finding threads of earlier Reviews that a Review resolved, for the dashboard. */
export function reviewResolvedKey(runName: string): string {
	return `${runName}/resolved`;
}

/**
 * The record that names the newest Review of a head commit that wrote its Findings. A second Review of the same head
 * commit has the Run name `<name>/2`, and so on.
 */
export function newestReviewKey(repo: RepoRef, number: number, headSha: string): string {
	return `${reviewRunName(repo, number, headSha)}/newest`;
}

/** A Finding thread that a follow-up disproved, with the number of comments the thread had then. */
type Disproved = { comments: number };

function disprovedKey(pr: PullRequestRef, threadId: string): string {
	return `${pr.repo.owner}/${pr.repo.name}#${pr.number}/disproved/${threadId}`;
}

/** Whether the `checkout` step would reuse the last Review of the pull request: an automatic Review of an unchanged diff. */
async function reusable(forge: Forge, runtime: DurableRuntime, request: ReviewRequest): Promise<boolean> {
	if (request.trigger !== "automatic") return false;
	const pr: PullRequestRef = { repo: request.repo, number: request.pullRequest.number };
	const last = (await runtime.readRecord(lastReviewKey(pr))) as LastReview | null;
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

function lastReviewKey(pr: PullRequestRef): string {
	return `${pr.repo.owner}/${pr.repo.name}#${pr.number}/last-review`;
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

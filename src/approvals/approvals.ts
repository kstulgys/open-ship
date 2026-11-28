// The Approvals engine. Each pull request event and each submitted review starts one Approvals Run. The Run reads
// the Policy, and the Nested Policies in the folders above the changed files, from the default branch, gathers the
// pull request facts, evaluates, and writes the result: the "Open Ship Approvals" Check, an approving review when the
// Policy allows it, and the dismissal of Open Ship's earlier approvals that no longer hold. A pull request that changes
// a Policy also gets a comment that lists its errors.
// After a push, a Rule's `reuse` can keep the approvals and Classifier answers of the last head commit evaluated, and
// `open-ship/diff` says how the push changed the diff.
//
// Runs of one pull request evaluate one at a time, so the last evaluation reads the latest Forge state. Every write
// first looks for what an earlier attempt wrote, so a Run that resumes after a restart writes nothing twice.
import { createHash } from "node:crypto";
import { defineWorkflow, type DurableRuntime, type Json, type RunContext, type StartRunResult } from "../durable/durable.ts";
import { type DiffFile, diffFiles } from "../forge/diff.ts";
import type { ClassifierWork, StewardEvent } from "../steward/steward.ts";
import {
	canWrite,
	type Forge,
	type MergeGroupRef,
	openerOf,
	type Permission,
	type PullRequestRef,
	type RepoRef,
	shortSha,
	type SubmittedReview,
} from "../forge/forge.ts";
import {
	breaksPolicyResult,
	type CheckResult,
	classifierText,
	type EarlierHead,
	evaluatePolicy,
	matchedClassifiers,
	matchingRules,
	policiesMode,
	MAX_CHANGED_FILES,
	mergeQueueStampResult,
	type Person,
	type PullRequestFacts,
	TITLES,
	tooLargeResult,
	unfinishedResult,
	unusablePolicyResult,
	withheldResult,
} from "./evaluate.ts";
import { errorText, withoutSecrets } from "../shared/errors.ts";
import {
	type CodeReviewResult,
	type FindingResolutions,
	hasOpenImportantFinding,
	listFindings,
	readCodeReview,
	type RequestReview,
} from "./code-review.ts";
import {
	type AnswerValue,
	type CallInputs,
	callName,
	callText,
	type ClassifierAnswer,
	type ClassifierName,
	type ClassifierValue,
	CODE_REVIEW,
	DIFF,
	diffAnswer,
	type DiffValue,
	REPO_CLASSIFIER_PREFIX,
} from "./conditions.ts";
import {
	inFolder,
	type PlacedPolicy,
	parsePolicies,
	parsePolicy,
	type Policy,
	type PolicyFile,
	policyFolder,
	type PolicyLocals,
	type PolicyMode,
	policyPathIn,
	POLICY_PATHS,
	policyClassifiers,
	policyFilesBytes,
	policyFilesLimitError,
	rawPolicyMode,
	usesInheritedLocal,
} from "./policy.ts";
import {
	answerOf,
	type ClassifierDefinition,
	type ClassifierRequest,
	type ClassifierResult,
	type ClassifierFindingState,
	classifierFindingsKey,
	classifierOfPath,
	classifierReadErrors,
	classifierResultKey,
	classifierRunName,
	type LoadedClassifier,
	loadClassifier,
	openClassifierFindings,
	type PostingTool,
	policyCalls,
	resolveCall,
	type RunInputs,
} from "./classifiers.ts";
import { REVIEW_LEVELS, type ReviewLevel } from "../instance-config/instance-config.ts";

export const APPROVALS_CHECK_NAME = "Open Ship Approvals";

const POLICY_COMMENT_MARKER = "<!-- open-ship-policy-check -->";
const APPROVAL_MARKER = "<!-- open-ship-approval -->";
const RESULTS_MARKER = "<!-- open-ship-approvals-results -->";

/**
 * What a Command or a comment change asks of an Approvals Run before it evaluates. `approve`: `@open-ship approve`
 * fills a Seat for its author on `sha` (a full or short SHA). `revoke`: the comment was edited or deleted. `rerun`:
 * `@open-ship approvals rerun [sha]` runs the Classifiers again; a full SHA from a maintainer also vouches for that
 * commit of a fork pull request. `resolve`: `@open-ship approvals resolve <ids>` records a Finding resolution by
 * `author` for each Finding and resolves its thread.
 */
export type ApprovalsAction =
	| { readonly type: "approve"; readonly commentId: number; readonly author: string; readonly sha: string }
	| { readonly type: "revoke"; readonly commentId: number }
	| { readonly type: "rerun"; readonly sha?: string }
	| { readonly type: "resolve"; readonly ids: readonly string[]; readonly author: string };

/** `wakeAt`: the Run sleeps until this time (epoch milliseconds) before it evaluates, as when a `max_age` runs out. */
type ApprovalsInput = { owner: string; repo: string; number: number; headSha: string; action?: ApprovalsAction & Json; wakeAt?: number };

export interface ApprovalsRequest {
	readonly repo: RepoRef;
	readonly number: number;
	readonly headSha: string;
	readonly deliveryId: string;
	readonly action?: ApprovalsAction;
	/** Evaluate at this time (epoch milliseconds), not now. */
	readonly wakeAt?: number;
}

/** A `merge_group` event: GitHub asks for the checks of a merge queue commit. */
export interface MergeGroupRequest {
	readonly repo: RepoRef;
	readonly group: MergeGroupRef;
	readonly deliveryId: string;
}

type StampInput = { owner: string; repo: string; headSha: string; headRef: string; baseRef: string };

/** A Seat filled by `@open-ship approve`, by comment ID. `at`: when Open Ship took the Command, for `max_age`. */
type CommentApprovals = Record<string, { author: string; sha: string; at?: number }>;

const FULL_SHA = /^[0-9a-f]{40}$/;

/** The last head commit that Approvals evaluated on a pull request, as `open-ship/diff` compares it. */
type HeadRecord = {
	sha: string;
	/** A hash of the lines that the diff adds and removes. */
	lines: string;
	/** The diff, for the Diff Classifier; `null` past `MAX_KEPT_DIFF` characters. */
	diff: string | null;
};

/**
 * What counted on a head commit, for `reuse` after the next push: the IDs of the approving reviews (Open Ship's own
 * too) and of the `@open-ship approve` comments, and the Classifier answers that conditions read.
 */
type HeldRecord = {
	reviews: number[];
	comments: string[];
	answers: Record<string, { value: ClassifierValue & Json; hash?: string }>;
};

/** The longest diff that Open Ship keeps to compare with the next push. A longer one is `different` from any other. */
const MAX_KEPT_DIFF = 200_000;
/** The budget of one Diff Classifier run: seconds and US dollars. */
const DIFF_BUDGET = { timeSeconds: 600, costUsd: 2 };

export interface ApprovalsEngineOptions {
	/** Start a Review of a head commit, for a Policy that reads `open-ship/code_review`. */
	readonly requestReview?: RequestReview;
	/** Send an event to the running Steward session of a pull request, if one runs. */
	readonly wakeSteward?: (pr: PullRequestRef, requestId: string, event: StewardEvent) => Promise<unknown>;
	/** Start an Approvals Run, as an event would: for another pull request, or for this one at a later time. */
	readonly evaluate?: (request: ApprovalsRequest) => Promise<unknown>;
	/** Start a custom Classifier run; false when none can start (for example at a Spend limit). */
	readonly startClassifier?: (request: ClassifierRequest) => Promise<boolean>;
	/**
	 * Whether Approvals is on (the default). With `agents.approvals: off`, every Approvals Run that starts, resumes or
	 * wakes from a `max_age` sleep ends at once and writes nothing.
	 */
	readonly on?: boolean;
}

export function createApprovalsEngine(forge: Forge, options: ApprovalsEngineOptions = {}) {
	const requestReview: RequestReview = options.requestReview ?? (async () => false);
	const queues = new Map<string, Promise<void>>();

	/** Run `work` after every earlier evaluation of the same pull request. */
	async function oneAtATime(key: string, work: () => Promise<void>): Promise<void> {
		const before = queues.get(key) ?? Promise.resolve();
		const mine = before.catch(() => undefined).then(work);
		const tail = mine.catch(() => undefined);
		queues.set(key, tail);
		try {
			await mine;
		} finally {
			if (queues.get(key) === tail) queues.delete(key);
		}
	}

	const workflow = defineWorkflow<ApprovalsInput, null>({
		name: "openship.approvals",
		version: 1,
		start: "evaluate",
		initial: () => null,
		steps: {
			async evaluate(input, state, run) {
				if (options.on === false) return { done: true };
				if (input.wakeAt !== undefined && run.now() < input.wakeAt) return { next: "evaluate", state, sleep: { until: input.wakeAt } };
				await oneAtATime(`${input.owner}/${input.repo}#${input.number}`, async () => {
					if (input.action) await applyAction(input, run);
					await evaluate(input, run);
				});
				return { done: true };
			},
		},
		async fail(input, _state, _run, error) {
			const repo: RepoRef = { owner: input.owner, name: input.repo };
			const ref: PullRequestRef = { repo, number: input.number };
			const result = unfinishedResult(await modeAfterError(repo, async (defaultBranch, root) => [await pullRequestMode(ref, defaultBranch, root)]), errorText(error));
			await writeCheck(repo, ref, input.headSha, result);
		},
	});

	// The Merge queue stamp: the Approvals Check on a merge group commit, from the Approvals Checks of its pull requests.
	const stampWorkflow = defineWorkflow<StampInput, null>({
		name: "openship.merge-queue-stamp",
		version: 1,
		start: "stamp",
		initial: () => null,
		steps: {
			async stamp(input) {
				if (options.on === false) return { done: true };
				await stampMergeGroup(input);
				return { done: true };
			},
		},
		async fail(input, _state, _run, error) {
			const repo: RepoRef = { owner: input.owner, name: input.repo };
			const group: MergeGroupRef = { headSha: input.headSha, headRef: input.headRef, baseRef: input.baseRef };
			const mode = await modeAfterError(repo, async (defaultBranch, root) => {
				const numbers = await forge.listMergeGroupPullRequests(repo, group);
				return Promise.all(numbers.map((number) => pullRequestMode({ repo, number }, defaultBranch, root)));
			});
			await upsertCheck(repo, input.headSha, stampExternalId(repo, input.headSha), unfinishedResult(mode, errorText(error)));
		},
	});

	/**
	 * The mode of a result after an error ended a Run: `enforce` when one of the `modes` is, or when Open Ship cannot
	 * read them. With no mode to read, the root Policy decides; with no root Policy that Open Ship can read, `enforce`.
	 */
	async function modeAfterError(
		repo: RepoRef,
		modes: (defaultBranch: string, root: PolicyFile) => Promise<readonly PolicyMode[]>,
	): Promise<PolicyMode> {
		try {
			const defaultBranch = await forge.getDefaultBranch(repo);
			const root = await readPolicy(forge, repo, defaultBranch);
			if (root === undefined) return "enforce";
			const read = await modes(defaultBranch, root).catch(() => undefined);
			if (read === undefined) return "enforce";
			if (read.length === 0) return rawPolicyMode(root.text);
			return read.includes("enforce") ? "enforce" : "observe";
		} catch {
			return "enforce";
		}
	}

	/**
	 * The mode of the Approvals Check of a pull request, by the rule of the Check itself: `enforce` when a Policy in
	 * Enforce mode holds a changed file. Policy files that cannot all be used give `enforce` when one of them asks for
	 * it. When the diff cannot be read (a change too large to fetch), only the root Policy counts.
	 */
	async function pullRequestMode(ref: PullRequestRef, defaultBranch: string, root: PolicyFile): Promise<PolicyMode> {
		let files: DiffFile[];
		try {
			files = diffFiles(await forge.getPullRequestDiff(ref));
		} catch {
			return rawPolicyMode(root.text);
		}
		const policyFiles = await readPolicyFiles(forge, ref.repo, defaultBranch, files, root);
		const parsed = parsePolicies(policyFiles);
		return parsed.ok ? policiesMode(parsed.policies, files) : rawMode(policyFiles);
	}

	async function stampMergeGroup(input: StampInput): Promise<void> {
		const repo: RepoRef = { owner: input.owner, name: input.repo };
		// A Repo with no Policy gets no Approvals Check, so its merge groups get no stamp either.
		const defaultBranch = await forge.getDefaultBranch(repo);
		const found = await readPolicy(forge, repo, defaultBranch);
		if (found === undefined) return;
		const group: MergeGroupRef = { headSha: input.headSha, headRef: input.headRef, baseRef: input.baseRef };
		const numbers = await forge.listMergeGroupPullRequests(repo, group);
		// Each pull request counts in the mode of its own Approvals Check.
		const pulls = await Promise.all(
			numbers.map(async (number) => {
				const ref: PullRequestRef = { repo, number };
				const { headSha } = await forge.getPullRequest(ref);
				const check = await forge.findCheck(repo, headSha, approvalsExternalId(ref, headSha));
				return { number, headSha, check, mode: await pullRequestMode(ref, defaultBranch, found) };
			}),
		);
		await upsertCheck(repo, input.headSha, stampExternalId(repo, input.headSha), mergeQueueStampResult(rawPolicyMode(found.text), pulls));
	}

	/** Record what a Command or a comment change asks. Each change can be made again after a restart. */
	async function applyAction(input: ApprovalsInput, run: RunContext): Promise<void> {
		const key = prKey(input);
		const action = input.action!;
		if (action.type === "resolve") {
			// The record comes first: the resolution counts even when a thread cannot be resolved.
			await run.updateRecord(resolutionsKey(key), (value) => {
				const resolutions = { ...((value ?? {}) as Record<string, string[]>) };
				for (const id of action.ids) {
					const by = resolutions[id] ?? [];
					if (!by.some((login) => login.toLowerCase() === action.author.toLowerCase())) resolutions[id] = [...by, action.author];
				}
				return resolutions as Json;
			});
			const ref: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
			for (const finding of await listFindings(forge, ref, input.headSha)) {
				if (!action.ids.includes(finding.id) || finding.threadId === undefined || finding.threadResolved) continue;
				await forge.resolveReviewThread(ref, finding.threadId);
			}
			return;
		}
		if (action.type === "approve" || action.type === "revoke") {
			await run.updateRecord(`${key}/comment-approvals`, (value) => {
				const approvals = { ...((value ?? {}) as CommentApprovals) };
				if (action.type === "approve") approvals[String(action.commentId)] = { author: action.author, sha: action.sha.toLowerCase(), at: run.now() };
				else delete approvals[String(action.commentId)];
				return approvals as Json;
			});
			return;
		}
		const sha = action.sha?.toLowerCase();
		if (sha !== undefined && FULL_SHA.test(sha)) {
			await run.updateRecord(`${key}/vouched`, (value) => {
				const vouched = (value ?? []) as string[];
				return vouched.includes(sha) ? vouched : [...vouched, sha];
			});
		}
		// Each rerun request adds one round for the commit: the Classifiers run again under new Run names.
		await run.updateRecord(roundKey(key, sha !== undefined && FULL_SHA.test(sha) ? sha : input.headSha), (value) => {
			const requests = (value ?? []) as string[];
			return requests.includes(run.runName) ? requests : [...requests, run.runName];
		});
	}

	async function evaluate(input: ApprovalsInput, run: RunContext): Promise<void> {
		const repo: RepoRef = { owner: input.owner, name: input.repo };
		const ref: PullRequestRef = { repo, number: input.number };
		const pr = await forge.getPullRequest(ref);
		const key = prKey(input);
		if (!pr.open) {
			await releaseWithheld(key, ref, run);
			return;
		}
		// A later push has its own Run; this commit's result no longer matters.
		if (pr.headSha !== input.headSha) return;
		const defaultBranch = await forge.getDefaultBranch(repo);
		const reviews = await forge.listSubmittedReviews(ref);
		// One approval of a commit would count for every open pull request with that head commit.
		const sharing = (await forge.listOpenPullRequestsWithHead(repo, pr.headSha)).filter((n) => n !== ref.number);
		if (sharing.length > 0) {
			if ((await readPolicy(forge, repo, defaultBranch)) === undefined) return;
			const result = withheldResult(sharing, pr.headSha);
			await writeApproval(ref, pr.headSha, false, reviews);
			await writeResults(ref, pr.headSha, result);
			await writeCheck(repo, ref, pr.headSha, result);
			await run.writeRecord(`${key}/withheld`, { sha: pr.headSha, with: sharing });
			// The other pull requests are withheld too; each one that is not yet is evaluated again.
			for (const other of sharing) {
				const check = await forge.findCheck(repo, pr.headSha, approvalsExternalId({ repo, number: other }, pr.headSha));
				if (check?.output?.title === TITLES.withheld()) continue;
				await options.evaluate?.({ repo, number: other, headSha: pr.headSha, deliveryId: `${run.runName}/withheld/${other}` });
			}
			return;
		}
		await releaseWithheld(key, ref, run);
		// A change this large is not read at all: its diff is too big to fetch and to judge.
		if (pr.changedFiles >= MAX_CHANGED_FILES) {
			const found = await readPolicy(forge, repo, defaultBranch);
			if (found === undefined) return;
			const result = tooLargeResult(await pullRequestMode(ref, defaultBranch, found), pr.changedFiles);
			await writeApproval(ref, pr.headSha, false, reviews);
			await writeResults(ref, pr.headSha, result);
			await writeCheck(repo, ref, pr.headSha, result);
			return;
		}
		const diff = await forge.getPullRequestDiff(ref);
		const files = diffFiles(diff);

		const headErrors = await checkChangedPolicyFiles(ref, pr.headSha, files);

		// The rules that apply are the ones on the default branch, never the pull request's own. The root Policy turns
		// Approvals on; the Nested Policies in the folders above the changed files join it.
		const found = await readPolicy(forge, repo, defaultBranch);
		if (found === undefined) return;
		const policyFiles = await readPolicyFiles(forge, repo, defaultBranch, files, found);
		const lines = changedLines(diff);
		const previous = await trackHead(key, pr.headSha, lines, diff, run);
		const parsed = parsePolicies(policyFiles);
		const policies = parsed.ok ? parsed.policies : [];
		const loaded = parsed.ok ? await loadClassifiers(repo, policies.map((p) => p.policy), defaultBranch) : new Map<string, LoadedClassifier>();
		const unusable = parsed.ok ? classifierErrors(policies, loaded) : parsed;
		const mode: PolicyMode = parsed.ok ? policiesMode(policies, files) : rawMode(policyFiles);

		let result: CheckResult;
		let wake = false;
		/** Open Ship's own earlier approvals that `reuse` keeps, and what counts on this head commit. */
		let keepOwn = new Set<number>();
		let holdOwn = new Set<number>();
		let heldNow: HeldRecord | undefined;
		let blocking: ClassifierWork[] = [];
		if (unusable) result = unusablePolicyResult(mode, unusable.path, unusable.errors);
		else if (headErrors.length > 0) result = breaksPolicyResult(mode, headErrors);
		else {
			// On a fork pull request, no Classifier answer counts until a maintainer vouches for the head commit.
			const fork = pr.headRepo.toLowerCase() !== `${repo.owner}/${repo.name}`.toLowerCase();
			const vouched = !fork || ((await run.readRecord(`${key}/vouched`)) as string[] | null)?.includes(pr.headSha.toLowerCase()) === true;
			const round = (((await run.readRecord(roundKey(key, pr.headSha))) as string[] | null)?.length ?? 0) + 1;
			let codeReview: Promise<CodeReviewResult> | undefined;
			/** Why a custom Classifier run ended with no result, as it stored it, for the summary. */
			const reasons = new Map<string, string>();
			// The calls of the Rules whose paths match a changed file merge before any run starts.
			const calls = policyCalls(matchingRules(policies, files).map(({ rule }) => rule));
			// The custom Classifiers of the Rules in Policies with `run: parallel` start at once; the others one at a time.
			const parallel = {
				calls: matchedClassifiers(policies, files, previous !== null),
				all: policies.every((p) => p.policy.run === "parallel"),
			};
			const startsAtOnce = new Set(parallel.calls.map((call) => call.name));
			// The Review level is the deepest that a call of `open-ship/code_review` asks for; none when no call names one.
			const levels = (calls.get(CODE_REVIEW) ?? []).map((call) => call?.level).filter((l) => typeof l === "string") as ReviewLevel[];
			const reviewLevel = levels.length === 0 ? undefined : REVIEW_LEVELS[Math.max(...levels.map((l) => REVIEW_LEVELS.indexOf(l)))];
			/** The custom Classifier runs started on this head commit; with `run: sequential`, one runs at a time. */
			const startedKey = `${key}/classifier-runs/${pr.headSha.toLowerCase()}`;
			const oneRuns = async () => {
				for (const name of ((await run.readRecord(startedKey)) ?? []) as string[]) {
					if ((await run.readRecord(classifierResultKey(name))) === null) return true;
				}
				return false;
			};
			/** One read of each run: calls whose inputs merge into the same run share it. */
			const runs = new Map<string, Promise<{ value: ClassifierValue; reason?: string }>>();
			/** Read a Classifier run's stored result, or start the run. */
			const readRun = async (
				definition: ClassifierDefinition,
				runName: string,
				inputs: RunInputs,
				atOnce: boolean,
			): Promise<{ value: ClassifierValue; reason?: string }> => {
				const stored = (await run.readRecord(classifierResultKey(runName))) as ClassifierResult | null;
				if (stored) {
					const reason = stored.status !== "answered" ? withoutSecrets(stored.reason.split("\n")[0]!.trim()) : undefined;
					if (stored.status !== "answered" || stored.findingsTool !== true) return { value: answerOf(definition, stored), ...(reason !== undefined && { reason }) };
					// A run that could post Findings: Rules read the Classifier's open Findings, as they are now.
					const posted = (await run.readRecord(classifierFindingsKey(ref, definition.name, inputs))) as ClassifierFindingState[] | null;
					const resolutions = ((await run.readRecord(resolutionsKey(key))) ?? {}) as FindingResolutions;
					return { value: answerOf(definition, stored, openClassifierFindings(posted, resolutions)) };
				}
				// The next Classifier starts when the one that runs stored its result, which evaluates the Policy again.
				if (!atOnce && (await oneRuns())) return { value: "pending" };
				const started = await (options.startClassifier?.({
					pr: ref,
					headSha: pr.headSha,
					title: pr.title,
					body: pr.body,
					baseRef: pr.baseRef,
					definition,
					...(Object.keys(inputs).length > 0 && { inputs }),
					round,
					payer: openerOf(pr),
					post: await postingTools(definition),
				}) ?? Promise.resolve(false));
				if (!started) return { value: "error" };
				await run.updateRecord(startedKey, (value) => {
					const names = (value ?? []) as string[];
					return names.includes(runName) ? names : [...names, runName];
				});
				return { value: "pending" };
			};
			/**
			 * The tools with which a Classifier run may post on the pull request. Outside text must not make Open Ship post:
			 * none on a fork pull request or for an author without write access. Observe mode keeps only `findings`.
			 */
			const postingTools = async (definition: ClassifierDefinition): Promise<PostingTool[]> => {
				const wanted = definition.tools.filter((t): t is PostingTool => t !== "code");
				if (wanted.length === 0 || fork || !canWrite(await forge.getPermission(repo, pr.author))) return [];
				return mode === "observe" ? wanted.filter((t) => t === "findings") : wanted;
			};
			/** The run that a call reads: calls of the same Classifier whose inputs merge share one run. */
			const runClassifier = async (name: ClassifierName, definition: ClassifierDefinition, inputs?: CallInputs): Promise<ClassifierValue> => {
				const runInputs = name === DIFF ? {} : resolveCall(definition, calls.get(name) ?? [], inputs);
				const runName = classifierRunName(ref, definition.name, pr.headSha, definition.hash, round, runInputs);
				let read = runs.get(runName);
				// The built-in Diff Classifier never waits in the queue of `run: sequential`.
				if (!read) runs.set(runName, (read = readRun(definition, runName, runInputs, parallel.all || startsAtOnce.has(name) || name === DIFF)));
				const { value, reason } = await read;
				if (reason !== undefined) reasons.set(callText(name, inputs), reason);
				return value;
			};
			const asked = new Map<string, Promise<ClassifierValue>>();
			// Each Classifier call is asked once per evaluation, however often a condition or a trial reads it.
			const classifier = (name: ClassifierName, inputs?: CallInputs): Promise<ClassifierValue> => {
				const call = callText(name, inputs);
				let value = asked.get(call);
				if (!value) asked.set(call, (value = ask(name, inputs)));
				return value;
			};
			const ask = async (name: ClassifierName, inputs?: CallInputs): Promise<ClassifierValue> => {
				if (!vouched) return "unvouched";
				if (name === CODE_REVIEW) {
					const resolutions = ((await run.readRecord(resolutionsKey(key))) ?? {}) as FindingResolutions;
					codeReview ??= readCodeReview(
						forge,
						ref,
						pr.headSha,
						requestReview,
						resolutions,
						reviewLevel && { level: reviewLevel, readRecord: (key) => run.readRecord(key) },
						(key) => run.readRecord(key),
					);
					return (await codeReview).value;
				}
				if (name === DIFF) return readDiff(previous, lines, (definition) => runClassifier(name, definition));
				const found = loaded.get(name);
				if (found?.kind !== "ok") return "error";
				return runClassifier(name, found.definition, inputs);
			};
			const held = previous === null ? null : ((await run.readRecord(heldKey(key, previous.sha))) as HeldRecord | null);
			for (const call of parallel.calls) await classifier(call.name, call.inputs);
			const gathered = await gatherFacts(
				ref,
				{ author: pr.author, authorIsBot: pr.authorIsBot, headSha: pr.headSha, baseRef: pr.baseRef, commits: pr.commits },
				files,
				reviews,
				classifier,
				((await run.readRecord(`${key}/comment-approvals`)) ?? {}) as CommentApprovals,
				held,
			);
			const earlier: EarlierHead | undefined =
				previous === null
					? undefined
					: {
							sha: previous.sha,
							approvers: gathered.earlier.approvers,
							classifier(name, inputs) {
								const answer = vouched ? held?.answers[callText(name, inputs)] : undefined;
								if (!answer) return undefined;
								// A changed Classifier definition keeps no earlier answer.
								if (name.startsWith(REPO_CLASSIFIER_PREFIX)) {
									const found = loaded.get(name);
									if (found?.kind !== "ok" || found.definition.hash !== answer.hash) return undefined;
								}
								return answer.value;
							},
						};
			const facts: PullRequestFacts = { ...gathered.facts, reason: (name) => reasons.get(name), now: run.now(), ...(earlier && { earlier }) };
			result = await evaluatePolicy(policies, facts);
			keepOwn = result.approve && result.kept?.seats === "all" ? new Set(held?.reviews ?? []) : new Set();
			// While the keep waits on a Classifier, Open Ship's earlier approval is neither dismissed nor counted.
			holdOwn = result.kept?.waiting === true ? new Set(held?.reviews ?? []) : new Set();
			heldNow = {
				reviews: [...gathered.head.reviews, ...(result.kept && result.kept.seats !== "none" ? gathered.earlier.reviews : [])],
				comments: [...gathered.head.comments, ...(result.kept && result.kept.seats !== "none" ? gathered.earlier.comments : [])],
				answers: heldAnswers(result, loaded),
			};
			// Every call of `open-ship/code_review` reads the same Review, whatever level it asks for.
			const reviewOpen = [...result.classifiers].some(([call, value]) => callName(call) === CODE_REVIEW && hasOpenImportantFinding(value));
			if (mode === "enforce" && codeReview && reviewOpen && result.conclusion !== "success") {
				// The Check waits on an open Important Finding when a passing Review would change its result.
				const passing = await evaluatePolicy(policies, {
					...facts,
					classifier: async (name, inputs) => (name === CODE_REVIEW ? "pass" : classifier(name, inputs)),
				});
				if (passing.title !== result.title || passing.conclusion !== result.conclusion) wake = true;
			}
			if (mode === "enforce" && result.conclusion !== "success") {
				blocking = await blockingClassifiers(policies, facts, result, loaded, pr.headSha);
			}
		}

		const standing = await writeApproval(ref, pr.headSha, result.approve, reviews, keepOwn, holdOwn);
		if (heldNow) await run.writeRecord(heldKey(key, pr.headSha), { ...heldNow, reviews: [...heldNow.reviews, ...standing] } as Json);
		await writeResults(ref, pr.headSha, result);
		await writeCheck(repo, ref, pr.headSha, result);
		// A result that `max_age` makes too old changes the Check with no event: evaluate again at that time.
		if (result.expiresAt !== undefined) {
			const wakeAt = result.expiresAt;
			await options.evaluate?.({ repo, number: ref.number, headSha: pr.headSha, deliveryId: `max-age/${key}/${pr.headSha}/${wakeAt}`, wakeAt });
		}
		if (wake) await wakeSteward(ref, pr.headSha);
		if (blocking.length > 0) {
			const requestId = `${ref.repo.owner}/${ref.repo.name}#${ref.number}/approvals-wake/${pr.headSha}/classifiers`;
			await options.wakeSteward?.(ref, requestId, { type: "look", classifiers: blocking });
		}
	}

	/**
	 * The custom Classifiers whose answer holds the Check: another answer would change the Check result. Each other
	 * answer is tried with the other Classifier results as they are, so the trial starts no Classifier run.
	 */
	async function blockingClassifiers(
		policies: readonly PlacedPolicy[],
		facts: PullRequestFacts,
		result: CheckResult,
		loaded: ReadonlyMap<string, LoadedClassifier>,
		headSha: string,
	): Promise<ClassifierWork[]> {
		const blocking: ClassifierWork[] = [];
		for (const [call, value] of result.classifiers) {
			const found = loaded.get(callName(call));
			if (!call.startsWith(REPO_CLASSIFIER_PREFIX) || typeof value !== "object" || !("outputs" in value) || found?.kind !== "ok") continue;
			for (const other of otherAnswers(found.definition, value)) {
				const trial = await evaluatePolicy(policies, {
					...facts,
					classifier: async (n, inputs) => {
						const text = callText(n, inputs);
						return text === call ? other : (result.classifiers.get(text) ?? "pending");
					},
				});
				if (trial.title !== result.title || trial.conclusion !== result.conclusion) {
					blocking.push({ name: call, question: found.definition.description, answer: classifierText(value), headSha });
					break;
				}
			}
		}
		return blocking;
	}

	async function gatherFacts(
		ref: PullRequestRef,
		pr: { author: string; authorIsBot: boolean; headSha: string; baseRef: string; commits: number },
		files: PullRequestFacts["files"],
		reviews: readonly SubmittedReview[],
		classifier: PullRequestFacts["classifier"],
		commentApprovals: CommentApprovals,
		held: HeldRecord | null,
	): Promise<{ facts: PullRequestFacts; head: Approvals; earlier: Approvals & { approvers: Person[] } }> {
		const permissions = new Map<string, Promise<Permission>>();
		const permission = (login: string) => {
			const key = login.toLowerCase();
			let found = permissions.get(key);
			if (!found) permissions.set(key, (found = forge.getPermission(ref.repo, login)));
			return found;
		};
		const teams = new Map<string, Promise<ReadonlySet<string>>>();
		const members = (org: string, team: string) => {
			const key = `${org}/${team}`.toLowerCase();
			let found = teams.get(key);
			if (!found) {
				found = forge.listTeamMembers(org, team).then((logins) => new Set(logins.map((l) => l.toLowerCase())));
				teams.set(key, found);
			}
			return found;
		};

		const opener: Person = { login: pr.author, isBot: pr.authorIsBot };
		const authors = new Set([pr.author, ...(await forge.listCommitAuthors(ref))].map((l) => l.toLowerCase()));

		// The latest approving or change-requesting review of each person decides; comments do not change it.
		const latest = new Map<string, SubmittedReview>();
		for (const review of reviews) {
			if (review.mine || review.state === "commented") continue;
			latest.set(review.author.toLowerCase(), review);
		}
		const approvers: Person[] = [];
		const changesRequestedBy: string[] = [];
		const head: Approvals = { reviews: [], comments: [] };
		// Approvals that counted on the earlier head commit. A dismissed one, or one that a later review replaced, is
		// never kept: only the latest review of each person can be.
		const earlier: Approvals & { approvers: Person[] } = { reviews: [], comments: [], approvers: [] };
		const keptReviews = new Set(held?.reviews ?? []);
		for (const review of latest.values()) {
			const counts = review.authorIsBot || canWrite(await permission(review.author));
			if (!counts) continue;
			if (review.state === "approved" && review.commitId === pr.headSha) {
				const at = review.submittedAt === undefined ? Number.NaN : Date.parse(review.submittedAt);
				approvers.push({ login: review.author, isBot: review.authorIsBot, ...(!Number.isNaN(at) && { approvedAt: at }) });
				head.reviews.push(review.id);
			} else if (review.state === "approved" && keptReviews.has(review.id)) {
				const at = review.submittedAt === undefined ? Number.NaN : Date.parse(review.submittedAt);
				earlier.approvers.push({ login: review.author, isBot: review.authorIsBot, ...(!Number.isNaN(at) && { approvedAt: at }) });
				earlier.reviews.push(review.id);
			} else if (review.state === "changes_requested") changesRequestedBy.push(review.author);
		}
		// `@open-ship approve` fills a Seat for its author on the commit it names, while the comment stands unchanged.
		const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
		const keptComments = new Set(held?.comments ?? []);
		for (const [id, approval] of Object.entries(commentApprovals)) {
			const onHead = pr.headSha.toLowerCase().startsWith(approval.sha);
			if (!onHead && !keptComments.has(id)) continue;
			if (changesRequestedBy.some((l) => same(l, approval.author))) continue;
			if (!canWrite(await permission(approval.author))) continue;
			const person: Person = { login: approval.author, isBot: false, ...(approval.at !== undefined && { approvedAt: approval.at }) };
			if (onHead) {
				head.comments.push(id);
				if (!approvers.some((a) => same(a.login, approval.author))) approvers.push(person);
			} else {
				earlier.comments.push(id);
				if (!earlier.approvers.some((a) => same(a.login, approval.author))) earlier.approvers.push(person);
			}
		}
		earlier.approvers = earlier.approvers.filter((e) => !approvers.some((a) => same(a.login, e.login)));
		// `pr/approved_by` holds the people who approved; an author or a bot never counts there.
		const approvedBy = approvers.filter((a) => !a.isBot && !authors.has(a.login.toLowerCase()));
		// A person with write access who opens a pull request fills one Seat, unless a People list excludes the authors.
		if (
			!opener.isBot &&
			!approvers.some((a) => a.login.toLowerCase() === opener.login.toLowerCase()) &&
			canWrite(await permission(opener.login))
		) {
			approvers.push(opener);
		}
		return {
			facts: {
				files,
				opener,
				authors,
				approvers,
				changesRequestedBy,
				members,
				baseRef: pr.baseRef,
				commits: pr.commits,
				approvedBy,
				classifier,
			},
			head,
			earlier,
		};
	}

	/**
	 * Keep exactly one approval of Open Ship when the result approves: the one on the head commit, or an earlier one that
	 * `reuse` keeps (`keep`, by review ID). Leave the ones in `hold` as they are, and dismiss every other one. Returns the
	 * IDs of the approvals that stand.
	 */
	async function writeApproval(
		ref: PullRequestRef,
		headSha: string,
		approve: boolean,
		reviews: readonly SubmittedReview[],
		keep: ReadonlySet<number> = new Set(),
		hold: ReadonlySet<number> = new Set(),
	): Promise<number[]> {
		const active = reviews.filter((r) => r.mine && r.state === "approved");
		const standing: number[] = [];
		for (const review of active) {
			if ((approve && (review.commitId === headSha || keep.has(review.id))) || hold.has(review.id)) {
				standing.push(review.id);
				continue;
			}
			const message =
				review.commitId === headSha
					? "The Policy no longer lets Open Ship approve this pull request."
					: `A new commit was pushed. Open Ship approved ${shortSha(review.commitId)} only.`;
			await forge.dismissReview(ref, review.id, message);
		}
		if (approve && !active.some((r) => standing.includes(r.id) && (r.commitId === headSha || keep.has(r.id)))) {
			const posted = await forge.postApproval(ref, {
				commitId: headSha,
				body: `Open Ship approves ${shortSha(headSha)}: every Rule of the Policy that applies lets Open Ship approve, and every Seat is filled.\n\n${APPROVAL_MARKER}`,
			});
			standing.push(posted.id);
		}
		return standing;
	}

	/**
	 * Record the head commit as the last one evaluated, and return the head commit evaluated before it: what
	 * `open-ship/diff` compares with and `reuse` keeps from. `null` on the first head commit.
	 */
	async function trackHead(key: string, headSha: string, lines: string, diff: string, run: RunContext): Promise<HeadRecord | null> {
		const last = (await run.readRecord(`${key}/evaluated`)) as HeadRecord | null;
		if (last?.sha !== headSha) {
			if (last) await run.writeRecord(`${key}/previous/${headSha}`, last);
			await run.writeRecord(`${key}/evaluated`, { sha: headSha, lines, diff: diff.length <= MAX_KEPT_DIFF ? diff : null });
		}
		return (await run.readRecord(`${key}/previous/${headSha}`)) as HeadRecord | null;
	}

	/**
	 * Evaluate again each pull request that was withheld with this one, once this one no longer has that head commit
	 * open: it closed, or it got a new head commit.
	 */
	async function releaseWithheld(key: string, ref: PullRequestRef, run: RunContext): Promise<void> {
		const held = (await run.readRecord(`${key}/withheld`)) as { sha: string; with: number[] } | null;
		if (!held) return;
		for (const other of held.with) {
			const pull = await forge.getPullRequest({ repo: ref.repo, number: other });
			if (!pull.open || pull.headSha !== held.sha) continue;
			await options.evaluate?.({ repo: ref.repo, number: other, headSha: held.sha, deliveryId: `${run.runName}/released/${other}` });
		}
		await run.writeRecord(`${key}/withheld`, null);
	}

	async function writeCheck(repo: RepoRef, ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void> {
		await upsertCheck(repo, headSha, approvalsExternalId(ref, headSha), result);
	}

	/** Create the Approvals Check with this external ID on a commit, or update the one that an earlier write made. */
	async function upsertCheck(repo: RepoRef, headSha: string, externalId: string, result: CheckResult): Promise<void> {
		const output = { title: result.title, summary: result.summary };
		const existing = await forge.findCheck(repo, headSha, externalId);
		if (!existing) {
			await forge.createCheck(repo, {
				name: APPROVALS_CHECK_NAME,
				headSha,
				externalId,
				status: result.status,
				...(result.conclusion && { conclusion: result.conclusion }),
				output,
			});
			return;
		}
		await forge.updateCheck(repo, existing.id, {
			status: result.status,
			...(result.conclusion && { conclusion: result.conclusion }),
			output,
		});
	}

	/**
	 * Wake the Steward session of the pull request, if one runs, to look at the open Important Findings that hold the
	 * Check. The session finds them itself and skips the ones it already worked on. It wakes once per head commit,
	 * however often the Policy is evaluated.
	 */
	async function wakeSteward(ref: PullRequestRef, headSha: string): Promise<void> {
		const requestId = `${ref.repo.owner}/${ref.repo.name}#${ref.number}/approvals-wake/${headSha}`;
		await options.wakeSteward?.(ref, requestId, { type: "look" });
	}

	/**
	 * Keep one results comment on a pull request whose Policy reads a Classifier: the Check title, each Classifier
	 * result and the Policy state. Each evaluation edits it in place. A pull request whose Policy reads no Classifier
	 * gets none, but a comment that exists is kept up to date.
	 */
	async function writeResults(ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void> {
		const existing = (await forge.listComments(ref)).find((c) => c.body.includes(RESULTS_MARKER));
		if (!existing && result.classifiers.size === 0 && result.advisory.size === 0) return;
		const body = [`**Open Ship Approvals** for ${shortSha(headSha)}: ${result.title}`, "", result.summary, "", RESULTS_MARKER].join("\n");
		if (!existing) await forge.postComment(ref, body);
		else if (existing.body !== body) await forge.editComment(ref.repo, existing.id, body);
	}

	/** Read the custom Classifiers that the Policies read, at a ref. */
	async function loadClassifiers(repo: RepoRef, policies: readonly Policy[], ref: string): Promise<Map<string, LoadedClassifier>> {
		const names = [...new Set(policies.flatMap(policyClassifiers))];
		const loaded = await Promise.all(names.map((name) => loadClassifier(forge, repo, name.slice(REPO_CLASSIFIER_PREFIX.length), ref)));
		return new Map(names.map((name, i) => [name, loaded[i]!]));
	}

	/**
	 * Validate the policy files that a pull request changes (the Policy and Classifier definitions) at its head commit,
	 * and comment on their errors. Returns the errors.
	 */
	async function checkChangedPolicyFiles(ref: PullRequestRef, headSha: string, files: PullRequestFacts["files"]): Promise<string[]> {
		const paths = files.flatMap((f) => [f.path, f.oldPath]);
		const changed: string[] = [];
		const errors: string[] = [];
		// The root Policy and each Nested Policy that the pull request changes, the root first. A Nested Policy is read
		// with the locals of the Policies above it at the head commit.
		const folders = [...new Set(paths.map(policyFolder).filter((f) => f !== undefined))].sort((a, b) => a.length - b.length);
		const read: PolicyFile[] = [];
		for (const folder of folders) {
			const found = await readPolicyIn(forge, ref.repo, folder, headSha);
			if (found === undefined) continue;
			changed.push(found.path);
			read.push(found);
			const parsed = parsePolicy(found.text, await localsAbove(ref.repo, folder, headSha));
			const own = parsed.ok ? classifierReadErrors(parsed.policy, await loadClassifiers(ref.repo, [parsed.policy], headSha)) : parsed.errors;
			errors.push(...(folder === "" ? own : own.map((e) => `In \`${found.path}\`: ${e}`)));
		}
		const below = await checkPoliciesBelow(ref.repo, headSha, folders, read);
		errors.push(...below);
		// A deleted Policy is named when the Nested Policies below it break.
		if (below.length > 0 && changed.length === 0) changed.push(...new Set(paths.filter((p) => policyFolder(p) !== undefined)));
		const names = [...new Set(paths.map(classifierOfPath).filter((n) => n !== undefined))];
		for (const name of names) {
			const loaded = await loadClassifier(forge, ref.repo, name, headSha);
			if (loaded.kind === "missing") continue;
			changed.push(`.open-ship/classifiers/${name}/`);
			if (loaded.kind === "invalid") errors.push(...loaded.errors);
		}
		if (changed.length > 0) await commentOnPolicy(ref, headSha, changed, errors);
		return errors;
	}

	/**
	 * Validate the unchanged Nested Policies below the changed Policies (`changedFolders`) at the head commit, and return
	 * their errors. A change to a Policy can remove a local that a Nested Policy below it uses, so each Nested Policy
	 * below that uses a local it does not write itself is validated with the locals at the head commit. The limits on
	 * Policy files count the changed Policy files (`changed`) and the Nested Policies below them. Nested Policies count
	 * only in a Repo with a root Policy.
	 */
	async function checkPoliciesBelow(repo: RepoRef, headSha: string, changedFolders: readonly string[], changed: readonly PolicyFile[]): Promise<string[]> {
		if (changedFolders.length === 0 || (await readPolicy(forge, repo, headSha)) === undefined) return [];
		const listed = await forge.listFiles(repo, headSha);
		if (listed === undefined) {
			return ["Policy files: Open Ship cannot list every file at the head commit, so it cannot check the Nested Policies below the changed Policy files"];
		}
		const policyFolders = new Set(
			listed.map(policyFolder).filter((f): f is string => f !== undefined && !f.split("/").includes(".open-ship")),
		);
		const isBelow = (folder: string) => changedFolders.some((c) => c !== folder && inFolder(c, `${folder}/x`) !== undefined);
		const folders = [...policyFolders].filter((f) => !changedFolders.includes(f) && isBelow(f)).sort();
		if (folders.length === 0) return [];
		const tooMany = policyFilesLimitError(changed.length + folders.length);
		if (tooMany !== undefined) return [tooMany];

		/** Each Policy file at the head commit, read once. */
		const reads = new Map<string, Promise<PolicyFile | undefined>>();
		const readOnce = (folder: string) => {
			if (!reads.has(folder)) reads.set(folder, readPolicyIn(forge, repo, folder, headSha));
			return reads.get(folder)!;
		};
		const queue = [...folders];
		const worker = async () => {
			for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) await readOnce(folder);
		};
		await Promise.all(Array.from({ length: POLICY_READS_AT_ONCE }, worker));
		const files = (await Promise.all(folders.map(readOnce))).filter((f) => f !== undefined);
		const tooLarge = policyFilesLimitError(changed.length + files.length, policyFilesBytes([...changed, ...files]));
		if (tooLarge !== undefined) return [tooLarge];

		/** The locals of the Policy in a folder, with the locals of the Policies above it. A Policy with errors gives only those above it. */
		const locals = new Map<string, Promise<PolicyLocals>>();
		const nearestAbove = (folder: string) => {
			const parts = folder.split("/");
			for (let i = parts.length - 1; i >= 0; i--) {
				const above = parts.slice(0, i).join("/");
				if (policyFolders.has(above) || above === "") return above;
			}
			return "";
		};
		const localsOf = (folder: string): Promise<PolicyLocals> => {
			if (!locals.has(folder)) {
				locals.set(
					folder,
					(async () => {
						const inherited = folder === "" ? new Map() : await localsOf(nearestAbove(folder));
						const file = await readOnce(folder);
						const parsed = file === undefined ? undefined : parsePolicy(file.text, inherited);
						return parsed?.ok ? parsed.locals : inherited;
					})(),
				);
			}
			return locals.get(folder)!;
		};

		const errors: string[] = [];
		for (const file of files) {
			if (!usesInheritedLocal(file.text)) continue;
			const parsed = parsePolicy(file.text, await localsOf(nearestAbove(file.folder)));
			const own = parsed.ok ? classifierReadErrors(parsed.policy, await loadClassifiers(repo, [parsed.policy], headSha)) : parsed.errors;
			errors.push(...own.map((e) => `In \`${file.path}\`: ${e}`));
		}
		return errors;
	}

	/** The locals that the Policies above `folder` give to a Nested Policy there, at a ref. */
	async function localsAbove(repo: RepoRef, folder: string, ref: string): Promise<PolicyLocals> {
		let locals: PolicyLocals = new Map();
		const parts = folder === "" ? [] : folder.split("/");
		for (let i = 0; i < parts.length; i++) {
			const found = await readPolicyIn(forge, repo, parts.slice(0, i).join("/"), ref);
			const parsed = found === undefined ? undefined : parsePolicy(found.text, locals);
			if (parsed?.ok) locals = parsed.locals;
		}
		return locals;
	}

	/** List the errors of the policy files that a pull request changes, in one comment that later pushes edit in place. */
	async function commentOnPolicy(ref: PullRequestRef, headSha: string, changed: readonly string[], errors: readonly string[]): Promise<void> {
		const existing = (await forge.listComments(ref)).find((c) => c.body.includes(POLICY_COMMENT_MARKER));
		const short = shortSha(headSha);
		const names = changed.map((p) => `\`${p}\``).join(", ");
		const one = changed.length === 1;
		let body: string;
		if (errors.length > 0) {
			const count = errors.length === 1 ? "1 error" : `${errors.length} errors`;
			body = [
				`**Open Ship**: ${names} in this pull request ${one ? "has" : "have"} ${count} (at ${short}). The policy files on the default branch stay in force until valid ones are merged.`,
				"",
				...errors.map((e) => `- ${e}`),
				"",
				POLICY_COMMENT_MARKER,
			].join("\n");
		} else {
			if (!existing) return;
			body = `**Open Ship**: ${names} in this pull request ${one ? "is" : "are"} valid (at ${short}).\n\n${POLICY_COMMENT_MARKER}`;
		}
		if (!existing) await forge.postComment(ref, body);
		else if (existing.body !== body) await forge.editComment(ref.repo, existing.id, body);
	}

	return {
		workflows: [workflow, stampWorkflow],
		/**
		 * Evaluate the Policy again after a Review of a head commit ended, when the Policy on the default branch reads
		 * the Review. Other Repos get no Approvals Run.
		 */
		async afterReview(runtime: DurableRuntime, pr: PullRequestRef, headSha: string, runName: string): Promise<StartRunResult | undefined> {
			const defaultBranch = await forge.getDefaultBranch(pr.repo);
			const found = await readPolicy(forge, pr.repo, defaultBranch);
			if (found === undefined) return undefined;
			if (!found.text.includes(CODE_REVIEW)) {
				const files = diffFiles(await forge.getPullRequestDiff(pr));
				const all = await readPolicyFiles(forge, pr.repo, defaultBranch, files, found);
				if (!all.some((f) => f.text.includes(CODE_REVIEW))) return undefined;
			}
			return this.start(runtime, { repo: pr.repo, number: pr.number, headSha, deliveryId: `${runName}/done` });
		},
		/** Evaluate the Policy again after a custom Classifier run stored its result. */
		afterClassifier(runtime: DurableRuntime, pr: PullRequestRef, headSha: string, runName: string): Promise<StartRunResult> {
			return this.start(runtime, { repo: pr.repo, number: pr.number, headSha, deliveryId: `${runName}/done` });
		},
		/** Post the Merge queue stamp on a merge group commit. A redelivered event starts nothing. */
		stampMergeGroup(runtime: DurableRuntime, request: MergeGroupRequest): Promise<StartRunResult> {
			const { repo, group } = request;
			return runtime.startRun(stampWorkflow, {
				name: `${stampExternalId(repo, group.headSha)}/${request.deliveryId}`,
				requestId: `${request.deliveryId}/merge-queue-stamp`,
				input: { owner: repo.owner, repo: repo.name, headSha: group.headSha, headRef: group.headRef, baseRef: group.baseRef },
			});
		},
		start(runtime: DurableRuntime, request: ApprovalsRequest): Promise<StartRunResult> {
			const { repo } = request;
			return runtime.startRun(workflow, {
				name: `${repo.owner}/${repo.name}#${request.number}/approvals/${request.headSha}/${request.deliveryId}`,
				requestId: `${request.deliveryId}/approvals`,
				input: {
					owner: repo.owner,
					repo: repo.name,
					number: request.number,
					headSha: request.headSha,
					...(request.action && { action: request.action as ApprovalsAction & Json }),
					...(request.wakeAt !== undefined && { wakeAt: request.wakeAt }),
				},
			});
		},
	};
}

/** The root Policy at a ref: `.open-ship/approvals.yml`, or `.open-ship/approvals.yaml` when the first does not exist. */
export function readPolicy(forge: Forge, repo: RepoRef, ref: string): Promise<PolicyFile | undefined> {
	return readPolicyIn(forge, repo, "", ref);
}

/** The Policy file of a folder at a ref (`""` is the Repo root), with the same two names as the root Policy. */
async function readPolicyIn(forge: Forge, repo: RepoRef, folder: string, ref: string): Promise<PolicyFile | undefined> {
	for (const name of POLICY_PATHS) {
		const path = policyPathIn(folder, name);
		const text = await forge.readFile(repo, path, ref);
		if (text !== undefined) return { folder, path, text };
	}
	return undefined;
}

/** How many Policy files Open Ship reads from the Forge at the same time. */
const POLICY_READS_AT_ONCE = 8;

/**
 * The Policy files that hold the changed files, at a ref: the root Policy (`root`) and the Nested Policy of each
 * folder above a changed file. There is no listing of the Repo's files, so Open Ship reads the Policy file names in
 * each such folder. A folder in a `.open-ship` folder holds no Policy.
 */
async function readPolicyFiles(forge: Forge, repo: RepoRef, ref: string, files: readonly DiffFile[], root: PolicyFile): Promise<PolicyFile[]> {
	const folders = new Set<string>();
	for (const path of files.flatMap((f) => [f.path, f.oldPath])) {
		const parts = path.split("/").slice(0, -1);
		for (let i = 1; i <= parts.length && parts[i - 1] !== ".open-ship"; i++) folders.add(parts.slice(0, i).join("/"));
	}
	const queue = [...folders].sort();
	const found: PolicyFile[] = [];
	const worker = async () => {
		for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) {
			const file = await readPolicyIn(forge, repo, folder, ref);
			if (file) found.push(file);
		}
	};
	await Promise.all(Array.from({ length: POLICY_READS_AT_ONCE }, worker));
	return [root, ...found.sort((a, b) => a.folder.localeCompare(b.folder))];
}

/** The mode of Policy files that cannot all be used: `enforce` when one of them asks for it. */
function rawMode(files: readonly PolicyFile[]): PolicyMode {
	return files.some((f) => rawPolicyMode(f.text) === "enforce") ? "enforce" : "observe";
}

/** The first Policy that reads a Classifier it cannot read, with its errors; `undefined` when there is none. */
function classifierErrors(policies: readonly PlacedPolicy[], loaded: ReadonlyMap<string, LoadedClassifier>): { path: string; errors: string[] } | undefined {
	for (const placed of policies) {
		const errors = classifierReadErrors(placed.policy, loaded);
		if (errors.length > 0) return { path: placed.path, errors };
	}
	return undefined;
}

/** The external ID of the Approvals Check on a head commit of a pull request. */
function approvalsExternalId(ref: PullRequestRef, headSha: string): string {
	return `${ref.repo.owner}/${ref.repo.name}#${ref.number}/approvals/${headSha}`;
}

/** The external ID of the Merge queue stamp on a merge group commit. */
function stampExternalId(repo: RepoRef, headSha: string): string {
	return `${repo.owner}/${repo.name}/merge-queue/${headSha}`;
}

/** The IDs of the approving reviews and `@open-ship approve` comments that count on a head commit. */
type Approvals = { reviews: number[]; comments: string[] };

/** The record of what counted on a head commit, for `reuse` after the next push. */
function heldKey(key: string, headSha: string): string {
	return `${key}/held/${headSha.toLowerCase()}`;
}

/**
 * The answer of `open-ship/diff` for the head commit: `trivial` when the same lines are added and removed as on the
 * earlier head commit, with no model call; otherwise the Diff Classifier run's answer. With no earlier head commit, or
 * an earlier diff too long to keep, the change is `different`.
 */
async function readDiff(
	previous: HeadRecord | null,
	lines: string,
	run: (definition: ClassifierDefinition) => Promise<ClassifierValue>,
): Promise<ClassifierValue> {
	if (previous === null) return diffAnswer("different");
	if (previous.lines === lines) return diffAnswer("trivial");
	if (previous.diff === null) return diffAnswer("different");
	const value = await run(diffDefinition(previous as HeadRecord & { diff: string }));
	if (typeof value !== "object") return value;
	if (!("outputs" in value)) return "incomplete";
	const answer = value.outputs.diff;
	// A Diff Classifier answer gets old from the time its run answered; `trivial` needs no model and never gets old.
	return answer?.type === "criteria" ? diffAnswer(answer.value as DiffValue, value.payerLine, value.answeredAt) : "incomplete";
}

/** The Diff Classifier as a Classifier definition: the `classifier` Model role compares the earlier diff with the new one. */
function diffDefinition(previous: HeadRecord & { diff: string }): ClassifierDefinition {
	const prompt = [
		"Compare two diffs of the same pull request: the diff of the head commit that was evaluated before (below), and the diff of the new head commit (after it).",
		"same_intent: the new diff makes the same change as the earlier one. Examples: a rebase or a merge of the base branch, a resolved conflict, a rename, or a change to comments or formatting that does not change what the code does.",
		"different: the new diff changes what the code does, adds or removes a change, or you cannot tell.",
		"",
		`Earlier diff (head commit ${previous.sha}):`,
		"```diff",
		previous.diff,
		"```",
	].join("\n");
	return {
		name: DIFF,
		description: "Does the new head commit make the same change as the earlier one?",
		model: "classifier",
		prompt,
		outputs: { diff: { type: "criteria", values: ["same_intent", "different"] } },
		budget: DIFF_BUDGET,
		tools: [],
		hash: createHash("sha256").update(previous.sha).update("\0").update(previous.diff).digest("hex").slice(0, 12),
	};
}

/**
 * A hash of the lines that a diff adds and removes, per file. Index lines, hunk line numbers and context lines are left
 * out, so a clean rebase gives the same hash. A binary file has no lines, so its new blob counts instead.
 */
function changedLines(diff: string): string {
	const kept: string[] = [];
	let blob = "";
	for (const line of diff.split("\n")) {
		if (line.startsWith("index ")) blob = line.split(" ")[1]?.split("..")[1] ?? "";
		else if (line.startsWith("Binary files ")) kept.push(`${line} ${blob}`);
		else if (/^(diff --git |old mode |new mode |new file mode |deleted file mode |rename from |rename to |[-+\\])/.test(line)) kept.push(line);
	}
	return createHash("sha256").update(kept.join("\n")).digest("hex");
}

/** The Classifier answers that conditions read on a head commit, the kept ones too, for the next push to keep. */
function heldAnswers(result: CheckResult, loaded: ReadonlyMap<string, LoadedClassifier>): HeldRecord["answers"] {
	const answers: HeldRecord["answers"] = {};
	for (const [call, value] of [...result.classifiers, ...(result.kept?.classifiers ?? [])]) {
		if (call === DIFF || (typeof value !== "object" && value !== "pass" && value !== "fail")) continue;
		const found = loaded.get(callName(call));
		answers[call] = { value: value as ClassifierValue & Json, ...(found?.kind === "ok" && { hash: found.definition.hash }) };
	}
	return answers;
}

function prKey(input: { owner: string; repo: string; number: number }): string {
	return `${input.owner}/${input.repo}#${input.number}`;
}

/** The record of the Finding resolutions of a pull request: who resolved each Finding ID with a Command. */
function resolutionsKey(key: string): string {
	return `${key}/finding-resolutions`;
}

/** The record that lists the rerun requests for a head commit; the round of its Classifier runs is one more. */
function roundKey(key: string, headSha: string): string {
	return `${key}/classifier-reruns/${headSha.toLowerCase()}`;
}

/** Each answer that differs from `answer` in one output: every other word, or the ends of a numeric range. */
function otherAnswers(definition: ClassifierDefinition, answer: ClassifierAnswer): ClassifierAnswer[] {
	const others: ClassifierAnswer[] = [];
	for (const [output, current] of Object.entries(answer.outputs)) {
		const def = definition.outputs[output];
		if (!def) continue;
		const values: AnswerValue[] =
			current.type === "numeric"
				? def.type === "numeric"
					? [def.min, def.max].filter((v) => v !== current.value).map((v) => ({ type: "numeric", value: v }))
					: []
				: current.values.filter((v) => v !== current.value).map((v) => ({ ...current, value: v }));
		for (const value of values) others.push({ ...answer, outputs: { ...answer.outputs, [output]: value } });
	}
	return others;
}

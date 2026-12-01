// The Approvals engine. Each pull request event and each submitted review starts one Approvals Run. The Run reads
// the Policy, and the Nested Policies in the folders above the changed files, from the default branch, gathers the
// pull request facts, evaluates, and writes the result: the "Open Ship Approvals" Check, an approving review when the
// Policy allows it, and the dismissal of Open Ship's earlier approvals that no longer hold. A pull request that changes
// a Policy also gets a comment that lists its errors. In a Repo with no root Policy file, the Default Policy of the
// Instance config takes the place of the root Policy.
// After a push, a Rule's `reuse` can keep the approvals and Classifier answers of the last head commit evaluated, and
// `open-ship/diff` says how the push changed the diff.
//
// Runs of one pull request evaluate one at a time, so the last evaluation reads the latest Forge state. Every write
// first looks for what an earlier attempt wrote, so a Run that resumes after a restart writes nothing twice.
//
// The parts of an evaluation live in their own modules: the Policy files (`policy-files.ts`), the Command records
// (`commands.ts`), Withheld (`withheld.ts`), Reuse after a push (`reuse.ts`), the Classifier calls
// (`classifier-calls.ts`), the people facts (`facts.ts`), the writes (`outcome.ts`), the wakes after a result
// (`wakes.ts`) and the Merge queue stamp (`merge-queue.ts`).
import { defineWorkflow, type DurableRuntime, type Json, type RunContext, type StartRunResult } from "../durable/durable.ts";
import { diffFiles } from "../forge/diff.ts";
import type { Forge, PullRequest, PullRequestRef, RepoRef, SubmittedReview } from "../forge/forge.ts";
import type { StewardEvent } from "../steward/steward.ts";
import { errorText } from "../shared/errors.ts";
import { evaluationClassifiers } from "./classifier-calls.ts";
import type { ClassifierRequest, LoadedClassifier } from "./classifiers.ts";
import type { RequestReview } from "./code-review.ts";
import { answerWithoutPolicy, type ApprovalsAction, applyAction, readCommentApprovals } from "./commands.ts";
import { CODE_REVIEW } from "./conditions.ts";
import {
	breaksPolicyResult,
	defaultPolicyResult,
	type CheckResult,
	evaluatePolicy,
	MAX_CHANGED_FILES,
	type PullRequestFacts,
	tooLargeResult,
	unfinishedResult,
	unusablePolicyResult,
} from "./evaluate.ts";
import { gatherFacts } from "./facts.ts";
import { createMergeQueueStamp, type MergeGroupRequest } from "./merge-queue.ts";
import { createPolicyChange, type PolicyChangeRequest } from "./policy-change.ts";
import { createApprovalsOutput, type KeptApprovals } from "./outcome.ts";
import { policiesMode } from "./rule-reach.ts";
import { type PlacedPolicy, parsePolicies, type PolicyMode } from "./policy.ts";
import { classifierErrors, createPolicyFiles, defaultPolicyFile, rawMode, readPolicy, readPolicyFiles } from "./policy-files.ts";
import { earlierHead, keptApprovals, readHeld, type TrackedHead, trackHead } from "./reuse.ts";
import { NO_STEWARD_WORK, type StewardWork, stewardWork, wakeAfterResult } from "./wakes.ts";
import { createWithheld } from "./withheld.ts";

export type { ApprovalsAction } from "./commands.ts";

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
	/** The YAML text of the Default Policy, which Approvals reads for each Repo with no root Policy file. */
	readonly defaultPolicy?: string;
}

/** What one evaluation of the Policy found: the result, what `reuse` keeps, and what the Steward can work on. */
interface Evaluation {
	readonly result: CheckResult;
	readonly kept?: KeptApprovals;
	readonly work?: StewardWork;
}

export function createApprovalsEngine(forge: Forge, options: ApprovalsEngineOptions = {}) {
	const requestReview: RequestReview = options.requestReview ?? (async () => false);
	const queues = new Map<string, Promise<void>>();
	const defaultPolicy = options.defaultPolicy === undefined ? undefined : defaultPolicyFile(options.defaultPolicy);
	const policyFiles = createPolicyFiles(forge, defaultPolicy);
	const output = createApprovalsOutput(forge);
	const withheld = createWithheld(forge, options.evaluate, defaultPolicy);
	const stamp = createMergeQueueStamp(forge, { on: options.on, ...(defaultPolicy && { defaultPolicy }) });

	/** The key of the queue in which the Runs of one pull request wait for each other. */
	function pullRequestQueue(ref: PullRequestRef): string {
		return `${ref.repo.owner}/${ref.repo.name}#${ref.number}`;
	}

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
				const ref: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
				await oneAtATime(pullRequestQueue(ref), async () => {
					if (input.action) await applyAction(forge, ref, input.headSha, input.action, run);
					await evaluate(ref, input.headSha, run, input.action);
				});
				return { done: true };
			},
		},
		async fail(input, _state, _run, error) {
			await failed({ repo: { owner: input.owner, name: input.repo }, number: input.number }, input.headSha, error);
		},
	});

	/** Write the result of an evaluation that an error ended. */
	async function failed(ref: PullRequestRef, headSha: string, error: unknown): Promise<void> {
		const mode = await policyFiles.modeAfterError(ref.repo, async (defaultBranch, root) => [await policyFiles.pullRequestMode(ref, defaultBranch, root)]);
		await output.writeCheck(ref, headSha, unfinishedResult(mode, errorText(error)));
	}

	// The Policy change Run evaluates and writes each pull request one at a time with its Approvals Runs, so the waiting
	// Check never comes between the evaluation of an Approvals Run and the result that it writes.
	const policyChange = createPolicyChange(forge, {
		on: options.on !== false,
		...(defaultPolicy && { defaultPolicy }),
		evaluate: (ref, headSha, run) => oneAtATime(pullRequestQueue(ref), () => evaluate(ref, headSha, run)),
		failed,
		writeCheck: (ref, headSha, result) => oneAtATime(pullRequestQueue(ref), () => output.writeCheck(ref, headSha, result)),
	});

	/**
	 * Evaluate the Policy for the head commit `headSha` of a pull request, and write the result. In a Repo with no
	 * Policy, nothing is written, and only `action` can get an answer.
	 */
	async function evaluate(ref: PullRequestRef, headSha: string, run: RunContext, action?: ApprovalsAction): Promise<void> {
		const { repo } = ref;
		const pr = await forge.getPullRequest(ref);
		if (!pr.open) {
			await withheld.release(ref, run);
			return;
		}
		// A later push has its own Run; this commit's result no longer matters.
		if (pr.headSha !== headSha) return;
		const defaultBranch = await forge.getDefaultBranch(repo);
		const reviews = await forge.listSubmittedReviews(ref);
		const withoutPolicy = () => answerWithoutPolicy(forge, ref, defaultBranch, action);
		// One approval of a commit would count for every open pull request with that head commit.
		const shared = await withheld.withhold(ref, pr.headSha, defaultBranch, reviews, run);
		if (shared === "no-policy") return withoutPolicy();
		if (shared === "withheld") return;
		// A change this large is not read at all: its diff is too big to fetch and to judge.
		if (pr.changedFiles >= MAX_CHANGED_FILES) {
			const found = await readPolicy(forge, repo, defaultBranch, defaultPolicy);
			if (found === undefined) return withoutPolicy();
			const tooLargeMode = await policyFiles.pullRequestMode(ref, defaultBranch, found);
			const tooLarge = tooLargeResult(tooLargeMode, pr.changedFiles);
			await output.publish(ref, pr.headSha, found === defaultPolicy ? defaultPolicyResult(tooLarge) : tooLarge, reviews, { mode: tooLargeMode });
			return;
		}
		const diff = await forge.getPullRequestDiff(ref);
		const files = diffFiles(diff);

		const headErrors = await policyFiles.checkChangedPolicyFiles(ref, pr.headSha, files);

		// The rules that apply are the ones on the default branch, never the pull request's own. The root Policy turns
		// Approvals on; the Nested Policies in the folders above the changed files join it.
		const found = await readPolicy(forge, repo, defaultBranch, defaultPolicy);
		if (found === undefined) return withoutPolicy();
		const all = await readPolicyFiles(forge, repo, defaultBranch, files, found);
		const head = await trackHead(run, ref, pr.headSha, diff);
		const parsed = parsePolicies(all);
		const policies = parsed.ok ? parsed.policies : [];
		const loaded = parsed.ok ? await policyFiles.loadClassifiers(repo, policies.map((p) => p.policy), defaultBranch) : new Map<string, LoadedClassifier>();
		const unusable = parsed.ok ? classifierErrors(policies, loaded) : parsed;
		const mode: PolicyMode = parsed.ok ? policiesMode(policies, files) : rawMode(all);

		const evaluated: Evaluation = unusable
			? { result: unusablePolicyResult(mode, unusable.path, unusable.errors) }
			: headErrors.length > 0
				? { result: breaksPolicyResult(mode, headErrors) }
				: await evaluatePolicies(ref, pr, run, { mode, policies, files, head, loaded, reviews });
		// A reader of the Check and of the results comment learns where the Default Policy comes from.
		const evaluation = found === defaultPolicy ? { ...evaluated, result: defaultPolicyResult(evaluated.result) } : evaluated;
		await output.publish(ref, pr.headSha, evaluation.result, reviews, { mode, ...(evaluation.kept && { kept: evaluation.kept }) });
		await wakeAfterResult(options, ref, pr.headSha, evaluation.result, evaluation.work ?? NO_STEWARD_WORK);
	}

	/** Evaluate usable Policies: gather the facts, ask the Classifiers, and apply `reuse`. */
	async function evaluatePolicies(
		ref: PullRequestRef,
		pr: PullRequest,
		run: RunContext,
		context: {
			readonly mode: PolicyMode;
			readonly policies: readonly PlacedPolicy[];
			readonly files: PullRequestFacts["files"];
			readonly head: TrackedHead;
			readonly loaded: ReadonlyMap<string, LoadedClassifier>;
			readonly reviews: readonly SubmittedReview[];
		},
	): Promise<Evaluation> {
		const { mode, policies, files, head, loaded, reviews } = context;
		const calls = await evaluationClassifiers({
			forge,
			run,
			ref,
			pr,
			mode,
			policies,
			files,
			head,
			loaded,
			requestReview,
			...(options.startClassifier && { startClassifier: options.startClassifier }),
		});
		const held = await readHeld(run, ref, head.previous);
		await calls.startParallel();
		const gathered = await gatherFacts(
			forge,
			ref,
			{ author: pr.author, authorIsBot: pr.authorIsBot, headSha: pr.headSha, baseRef: pr.baseRef, commits: pr.commits },
			files,
			reviews,
			calls.classifier,
			await readCommentApprovals(run, ref),
			held,
		);
		const earlier = earlierHead(head.previous, held, gathered.earlier.approvers, calls.vouched, loaded);
		const facts: PullRequestFacts = { ...gathered.facts, reason: calls.reason, now: run.now(), ...(earlier && { earlier }) };
		const result = await evaluatePolicy(policies, facts);
		return {
			result,
			kept: keptApprovals(run, ref, pr.headSha, result, held, gathered, loaded),
			work: await stewardWork(mode, policies, facts, result, loaded, pr.headSha, calls.askedCodeReview()),
		};
	}

	return {
		workflows: [workflow, stamp.workflow, policyChange.workflow],
		/**
		 * Evaluate the Policy again after a Review of a head commit ended, when the Policy on the default branch reads
		 * the Review. Other Repos get no Approvals Run.
		 */
		async afterReview(runtime: DurableRuntime, pr: PullRequestRef, headSha: string, runName: string): Promise<StartRunResult | undefined> {
			const defaultBranch = await forge.getDefaultBranch(pr.repo);
			const found = await readPolicy(forge, pr.repo, defaultBranch, defaultPolicy);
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
		/** Evaluate each open pull request of a Repo again after a push changed the Policy. A redelivered push starts nothing. */
		policyChanged(runtime: DurableRuntime, request: PolicyChangeRequest): Promise<StartRunResult> {
			return policyChange.start(runtime, request);
		},
		/** Post the Merge queue stamp on a merge group commit. A redelivered event starts nothing. */
		stampMergeGroup(runtime: DurableRuntime, request: MergeGroupRequest): Promise<StartRunResult> {
			return stamp.start(runtime, request);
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

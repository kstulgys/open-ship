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
// The parts of an evaluation live in their own modules: the Governing Policies (`governing-policies.ts`), the Command
// records (`commands.ts`), Withheld (`withheld.ts`), Reuse after a push (`reuse.ts`), the Classifier calls
// (`classifier-calls.ts`), the people facts (`facts.ts`), the writes (`outcome.ts`), the wakes after a result
// (`wakes.ts`) and the Merge queue stamp (`merge-queue.ts`).
import { defineWorkflow, type DurableRuntime, type Json, type RunContext, type StartRunResult } from "../runs/workflow.ts";
import { diffFiles } from "../forge/diff.ts";
import type { Forge, PullRequest, PullRequestRef, RepoRef, SubmittedReview } from "../forge/forge.ts";
import type { ReviewStart } from "../review/start.ts";
import type { StewardEvent } from "../steward/steward.ts";
import { errorText } from "../shared/errors.ts";
import { evaluationClassifiers } from "./classifier-calls.ts";
import type { ClassifierRequest, LoadedClassifier } from "./classifiers.ts";
import type { RequestReview } from "./code-review.ts";
import { answerWithoutPolicy, type ApprovalsAction, applyAction, readCommentApprovals } from "./commands.ts";
import {
	breaksPolicyResult,
	type CheckResult,
	evaluatePolicy,
	MAX_CHANGED_FILES,
	type PullRequestFacts,
	resultUnderRoot,
	tooLargeResult,
	unfinishedResult,
	unusablePolicyResult,
} from "./evaluate.ts";
import { gatherFacts } from "./facts.ts";
import { createMergeQueueStamp, type MergeGroupRequest } from "./merge-queue.ts";
import { createPolicyChange, type PolicyChangeRequest } from "./policy-change.ts";
import { createApprovalsOutput, type KeptApprovals } from "./outcome.ts";
import { createGoverningPolicies, type GoverningPolicies } from "./governing-policies.ts";
import type { PlacedPolicy, PolicyFile, PolicyMode } from "./policy.ts";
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
	/** The Review start, which starts the Review of a head commit for a Policy that reads `open-ship/code_review`. */
	readonly reviewStart?: ReviewStart;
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
	/** The Default Policy (`defaultPolicyFile`), which Approvals reads for each Repo with no root Policy file. */
	readonly defaultPolicy?: PolicyFile | undefined;
}

/** What one evaluation of the Policy found: the result, what `reuse` keeps, and what the Steward can work on. */
interface Evaluation {
	readonly result: CheckResult;
	readonly kept?: KeptApprovals;
	readonly work?: StewardWork;
}

export function createApprovalsEngine(forge: Forge, options: ApprovalsEngineOptions = {}) {
	// A Review that starts, or a Review of the head commit that started before, makes `open-ship/code_review` pending.
	const requestReview: RequestReview = async (pr, headSha, asked) => {
		const result = await options.reviewStart?.start(pr, { kind: "policy", headSha, ...(asked && { asked }) });
		return result === "started" || result === "duplicate";
	};
	const queues = new Map<string, Promise<void>>();
	const governingPolicies = createGoverningPolicies(forge, options.defaultPolicy);
	const output = createApprovalsOutput(forge);
	const withheld = createWithheld(forge, options.evaluate);
	const stamp = createMergeQueueStamp(forge, governingPolicies, { on: options.on });

	/** The key of the queue in which the Runs of one pull request wait for each other. */
	function pullRequestQueue(ref: PullRequestRef): string {
		return `${ref.repo.owner}/${ref.repo.name}#${ref.number}`;
	}

	/**
	 * Run `work` after every earlier evaluation of the same pull request in this process. The Run host runs the Approvals
	 * Runs of one pull request one at a time on any node (`stepKey` in src/program/runs.ts); this queue also keeps the
	 * Policy change Run, which runs on the Repo, from writing between an evaluation and its result on this node.
	 */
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
		const mode = await governingPolicies.modeAfterError(ref.repo, async () => [ref.number]);
		await output.writeCheck(ref, headSha, unfinishedResult(mode, errorText(error)));
	}

	// The Policy change Run evaluates and writes each pull request one at a time with its Approvals Runs, so the waiting
	// Check never comes between the evaluation of an Approvals Run and the result that it writes.
	const policyChange = createPolicyChange(forge, governingPolicies, {
		on: options.on !== false,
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
		const withhold = (governing: GoverningPolicies) =>
			withheld.withhold(ref, pr.headSha, governing.kind === "none" ? undefined : governing.mode, reviews, run);
		// A change this large is not read at all: its diff is too big to fetch and to judge.
		if (pr.changedFiles >= MAX_CHANGED_FILES) return evaluateTooLarge(ref, pr, defaultBranch, reviews, run, withoutPolicy);
		// The rules that apply are the ones on the default branch, never the pull request's own. The root Policy turns
		// Approvals on; the Nested Policies in the folders above the changed files join it. The Run fetches the diff once
		// and reads the Governing Policies once, and Withheld gets the mode of that answer.
		let diff: string;
		try {
			diff = await forge.getPullRequestDiff(ref);
		} catch (error) {
			// Without the diff, the Governing Policies give the root mode, and Withheld uses it. A pull request that is
			// alone fails.
			const shared = await withhold(await governingPolicies.read(ref, { defaultBranch, diff: null }));
			if (shared === "no-policy") return withoutPolicy();
			if (shared === "withheld") return;
			throw error;
		}
		const governing = await governingPolicies.read(ref, { defaultBranch, diff });
		const shared = await withhold(governing);
		if (shared === "no-policy") return withoutPolicy();
		if (shared === "withheld") return;
		const files = diffFiles(diff);

		const headErrors = await governingPolicies.checkChangedPolicyFiles(ref, pr.headSha, files);

		if (governing.kind === "none") return withoutPolicy();
		const head = await trackHead(run, ref, pr.headSha, diff);
		const { mode } = governing;

		const evaluation: Evaluation =
			governing.kind === "unusable"
				? { result: unusablePolicyResult(mode, governing.path, governing.errors) }
				: headErrors.length > 0
					? { result: breaksPolicyResult(mode, headErrors) }
					: await evaluatePolicies(ref, pr, run, { mode, policies: governing.policies, files, head, loaded: governing.loaded, reviews });
		// A reader of the Check and of the results comment learns where the Default Policy comes from.
		const result = resultUnderRoot(governing.root, evaluation.result);
		await output.publish(ref, pr.headSha, result, reviews, { mode, ...(evaluation.kept && { kept: evaluation.kept }) });
		await wakeAfterResult(options, ref, pr.headSha, result, evaluation.work ?? NO_STEWARD_WORK);
	}

	/**
	 * Write the result of a change too large to evaluate, after Withheld as for any change. Its mode comes from the mode
	 * of the Check, which loads no Classifier definition and keeps the root mode when the diff cannot be read.
	 */
	async function evaluateTooLarge(
		ref: PullRequestRef,
		pr: PullRequest,
		defaultBranch: string,
		reviews: readonly SubmittedReview[],
		run: RunContext,
		withoutPolicy: () => Promise<void>,
	): Promise<void> {
		const root = await governingPolicies.rootPolicy(ref.repo, defaultBranch);
		const governed = root && { root, mode: await governingPolicies.mode(ref, defaultBranch, root) };
		const shared = await withheld.withhold(ref, pr.headSha, governed?.mode, reviews, run);
		if (shared === "withheld") return;
		if (governed === undefined) return withoutPolicy();
		const { mode } = governed;
		await output.publish(ref, pr.headSha, resultUnderRoot(governed.root, tooLargeResult(mode, pr.changedFiles)), reviews, { mode });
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
		 * Evaluate the Policy again after a Review of a head commit ended, when a Rule of the usable Governing Policies
		 * reads the Review. No Policy, Policies that Open Ship cannot read with the diff, and Policies that cannot be used
		 * start no Approvals Run.
		 */
		async afterReview(runtime: DurableRuntime, pr: PullRequestRef, headSha: string, runName: string): Promise<StartRunResult | undefined> {
			const governing = await governingPolicies.read(pr);
			if (governing.kind !== "usable" || !governing.readsReview) return undefined;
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
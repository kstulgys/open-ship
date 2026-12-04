// The Approvals engine. Each pull request event and each submitted review starts one Approvals Run. The Run reads
// the Policy, and the Nested Policies in the folders above the changed files, from the default branch, gathers the
// pull request facts, evaluates, and writes the result: the "Open Ship Approvals" Check, an approving review when the
// Policy allows it, and the dismissal of Open Ship's earlier approvals that no longer hold. A pull request that changes
// a Policy also gets a comment that lists its errors. In a Repo with no root Policy file, the Default Policy of the
// Instance config takes the place of the root Policy.
// After a push, a Rule's `reuse` can keep the approvals and Classifier answers of the last head commit evaluated, and
// `open-ship/diff` says how the push changed the diff.
//
// The evaluations of one pull request run one at a time (the `ApprovalsQueue` aggregate and the `EvaluateApprovals`
// saga of `approvals-sagas.ts`), so the last evaluation reads the latest Forge state. Every write first looks for what
// an earlier attempt wrote, so an evaluation that runs again after a restart writes nothing twice.
//
// The parts of an evaluation live in their own modules: the Governing Policies (`governing-policies.ts`), the Command
// records (`commands.ts`), Withheld (`withheld.ts`), Reuse after a push (`reuse.ts`), the Classifier calls
// (`classifier-calls.ts`), the people facts (`facts.ts`), the writes (`outcome.ts`), the wakes after a result
// (`wakes.ts`) and the Merge queue stamp (`merge-queue.ts`).
import type { DurableRuntime, Json, StartRunResult } from "../runs/workflow.ts";
import { diffFiles } from "../forge/diff.ts";
import type { Forge, PullRequest, PullRequestRef, RepoRef, SubmittedReview } from "../forge/forge.ts";
import type { ReviewStart } from "../review/start.ts";
import type { StewardEvent } from "../steward/steward.ts";
import { errorText, ForgeAccessError, isTransientError } from "../shared/errors.ts";
import type { ApprovalsRequestEntry, EvaluationOutcome } from "./approvals-state.ts";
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
import { createPolicyChange, type PolicyChangeListing, type PolicyChangeRequest } from "./policy-change.ts";
import { createApprovalsOutput, type KeptApprovals } from "./outcome.ts";
import { createGoverningPolicies, type GoverningPolicies } from "./governing-policies.ts";
import type { PlacedPolicy, PolicyFile, PolicyMode } from "./policy.ts";
import type { ApprovalsFacts, ApprovalsRun } from "./records.ts";
import { earlierHead, keptApprovals, readHeld, type TrackedHead, trackHead } from "./reuse.ts";
import { NO_STEWARD_WORK, type StewardWork, stewardWork, wakeAfterResult } from "./wakes.ts";
import { createWithheld } from "./withheld.ts";

export type { ApprovalsAction } from "./commands.ts";

/** How many times an evaluation runs before its transient error fails it, and the wait before each retry. */
const EVALUATION_ATTEMPTS = 3;
const EVALUATION_RETRY_DELAYS_MS = [1_000, 5_000];

export interface ApprovalsRequest {
	readonly repo: RepoRef;
	readonly number: number;
	readonly headSha: string;
	readonly deliveryId: string;
	readonly action?: ApprovalsAction;
	/** Evaluate at this time (epoch milliseconds), not now. */
	readonly wakeAt?: number;
}

/** Where the requests for an evaluation go: the `ApprovalsQueue` of the pull request, or the `PolicyChange` saga. */
export interface ApprovalsRequests {
	/** Queue an evaluation; one with a `wakeAt` in the future is scheduled for that time. */
	request(request: ApprovalsRequest): Promise<void>;
	/** Start the Policy change Run of a push. A redelivered push starts nothing. */
	policyChanged(request: PolicyChangeRequest): Promise<void>;
}

export interface ApprovalsEngineOptions {
	/** Where the requests for an evaluation go. */
	readonly requests: ApprovalsRequests;
	/** The facts of Approvals of each pull request. */
	readonly facts: ApprovalsFacts;
	/** The record of a Classifier run or a Review (`recordOf`). */
	readonly readRecord: (key: string) => Promise<Json>;
	/** The Instance clock. Default: the system clock. */
	readonly now?: () => number;
	readonly log?: (message: string, error?: unknown) => void;
	/** The Review start, which starts the Review of a head commit for a Policy that reads `open-ship/code_review`. */
	readonly reviewStart?: ReviewStart;
	/** Send an event to the running Steward session of a pull request, if one runs. */
	readonly wakeSteward?: (pr: PullRequestRef, requestId: string, event: StewardEvent) => Promise<unknown>;
	/** Start a custom Classifier run; false when none can start (for example at a Spend limit). */
	readonly startClassifier?: (request: ClassifierRequest) => Promise<boolean>;
	/**
	 * Whether Approvals is on (the default). With `agents.approvals: off`, every evaluation, also one that a `max_age`
	 * scheduled, and every Policy change Run ends at once and writes nothing.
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

export function createApprovalsEngine(forge: Forge, options: ApprovalsEngineOptions) {
	// A Review that starts, or a Review of the head commit that started before, makes `open-ship/code_review` pending.
	const requestReview: RequestReview = async (pr, headSha, asked) => {
		const result = await options.reviewStart?.start(pr, { kind: "policy", headSha, ...(asked && { asked }) });
		return result === "started" || result === "duplicate";
	};
	const governingPolicies = createGoverningPolicies(forge, options.defaultPolicy);
	const output = createApprovalsOutput(forge);
	const start = (request: ApprovalsRequest) => options.requests.request(request);
	const withheld = createWithheld(forge, start);
	const stamp = createMergeQueueStamp(forge, governingPolicies, { on: options.on });
	const now = options.now ?? Date.now;
	const log = options.log ?? (() => {});

	/** The evaluation `runName` of the pull request `ref`. */
	function runOf(ref: PullRequestRef, runName: string): ApprovalsRun {
		return {
			runName,
			now,
			readRecord: options.readRecord,
			facts: () => options.facts.read(ref),
			record: (fact) => options.facts.record(ref, fact),
		};
	}

	/** Write the result of an evaluation that an error ended. */
	async function failed(ref: PullRequestRef, headSha: string, error: unknown): Promise<void> {
		const mode = await governingPolicies.modeAfterError(ref.repo, async () => [ref.number]);
		await output.writeCheck(ref, headSha, unfinishedResult(mode, errorText(error)));
	}

	// The Policy change Run writes each pull request through its evaluation queue, so the waiting Check never comes
	// between an evaluation and the result that it writes.
	const policyChange = createPolicyChange(forge, governingPolicies, {
		evaluate: (ref, headSha, run) => evaluate(ref, headSha, run),
		failed,
		writeCheck: (ref, headSha, result) => output.writeCheck(ref, headSha, result),
	});

	/**
	 * Run the evaluation of one request of the queue, and say how it ended. A transient error runs it again, up to
	 * `EVALUATION_ATTEMPTS` times in all; when it still fails, the unfinished result is written. Without access to the
	 * Forge, it writes nothing, and the next event evaluates again.
	 */
	async function runEvaluation(ref: PullRequestRef, request: ApprovalsRequestEntry): Promise<EvaluationOutcome> {
		if (options.on === false) return "done";
		const run = runOf(ref, request.run);
		const { cause, headSha } = request;
		for (let attempt = 1; ; attempt++) {
			try {
				if (cause.type === "policy-wait") await policyChange.wait(ref, headSha, cause.branch);
				else if (cause.type === "policy-change") await policyChange.evaluate(ref, headSha, cause.branch, run);
				else {
					const action = cause.action as ApprovalsAction | undefined;
					if (action) await applyAction(forge, ref, headSha, action, run);
					await evaluate(ref, headSha, run, action);
				}
				return "done";
			} catch (error) {
				if (error instanceof ForgeAccessError) {
					log(`${error.message}. The evaluation ${request.run} stopped; the next event starts it again.`);
					return "failed";
				}
				if (cause.type === "event" && attempt < EVALUATION_ATTEMPTS && isTransientError(error)) {
					log(`Evaluation ${request.run} failed, and runs again`, error);
					await new Promise((resolve) => setTimeout(resolve, EVALUATION_RETRY_DELAYS_MS[attempt - 1]));
					continue;
				}
				log(`Evaluation ${request.run} failed`, error);
				if (cause.type === "event") await failed(ref, headSha, error).catch((failure: unknown) => log(`Evaluation ${request.run}: the unfinished result failed`, failure));
				return "failed";
			}
		}
	}

	/**
	 * Evaluate the Policy for the head commit `headSha` of a pull request, and write the result. In a Repo with no
	 * Policy, nothing is written, and only `action` can get an answer.
	 */
	async function evaluate(ref: PullRequestRef, headSha: string, run: ApprovalsRun, action?: ApprovalsAction): Promise<void> {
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
		const head = await trackHead(run, pr.headSha, diff);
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
		await wakeAfterResult({ evaluate: start, ...(options.wakeSteward && { wakeSteward: options.wakeSteward }) }, ref, pr.headSha, result, evaluation.work ?? NO_STEWARD_WORK);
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
		run: ApprovalsRun,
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
		run: ApprovalsRun,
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
		const held = await readHeld(run, head.previous);
		await calls.startParallel();
		const gathered = await gatherFacts(
			forge,
			ref,
			{ author: pr.author, authorIsBot: pr.authorIsBot, headSha: pr.headSha, baseRef: pr.baseRef, commits: pr.commits },
			files,
			reviews,
			calls.classifier,
			await readCommentApprovals(run),
			held,
		);
		const earlier = earlierHead(head.previous, held, gathered.earlier.approvers, calls.vouched, loaded);
		const facts: PullRequestFacts = { ...gathered.facts, reason: calls.reason, now: run.now(), ...(earlier && { earlier }) };
		const result = await evaluatePolicy(policies, facts);
		return {
			result,
			kept: keptApprovals(run, pr.headSha, result, held, gathered, loaded),
			work: await stewardWork(mode, policies, facts, result, loaded, pr.headSha, calls.askedCodeReview()),
		};
	}

	return {
		workflows: [stamp.workflow],
		/**
		 * Evaluate the Policy again after a Review of a head commit ended, when a Rule of the usable Governing Policies
		 * reads the Review. No Policy, Policies that Open Ship cannot read with the diff, and Policies that cannot be used
		 * request no evaluation.
		 */
		async afterReview(pr: PullRequestRef, headSha: string, runName: string): Promise<void> {
			const governing = await governingPolicies.read(pr);
			if (governing.kind !== "usable" || !governing.readsReview) return;
			await start({ repo: pr.repo, number: pr.number, headSha, deliveryId: `${runName}/done` });
		},
		/** Evaluate the Policy again after a custom Classifier run stored its result. */
		afterClassifier: (pr: PullRequestRef, headSha: string, runName: string): Promise<void> =>
			start({ repo: pr.repo, number: pr.number, headSha, deliveryId: `${runName}/done` }),
		/** Evaluate each open pull request of a Repo again after a push changed the Policy. A redelivered push starts nothing. */
		policyChanged: (request: PolicyChangeRequest): Promise<void> => options.requests.policyChanged(request),
		/** Post the Merge queue stamp on a merge group commit. A redelivered event starts nothing. */
		stampMergeGroup(runtime: DurableRuntime, request: MergeGroupRequest): Promise<StartRunResult> {
			return stamp.start(runtime, request);
		},
		/** Request an evaluation of the Policy for a head commit of a pull request. */
		start,
		/** Run the evaluation of one request of the queue of a pull request (the `EvaluateApprovals` saga calls it). */
		runEvaluation,
		/** What a Policy change Run works on; `null` with Approvals off, when the Run writes nothing. */
		listPolicyChange: async (repo: RepoRef): Promise<PolicyChangeListing | null> => (options.on === false ? null : policyChange.list(repo)),
	};
}

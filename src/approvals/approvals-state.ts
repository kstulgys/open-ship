// The Approvals of one pull request, as two Domain aggregates with the id of the pull request aggregate. `ApprovalsQueue`
// holds the queue of the evaluations that wait and the one evaluation that runs. `PullRequestApprovals` holds the facts
// that Approvals keeps between evaluations: the `@open-ship approve` comments, the
// vouched fork commits, the Classifier reruns, the Finding resolutions, Withheld, the head commits evaluated and what
// counted on each one. The two are apart so that the Domain prover can read the queue: it cannot read the facts, which
// are maps keyed by commit and by comment.
//
// One evaluation of a pull request runs at a time, on any node of a pool: `BeginEvaluation` takes the oldest request
// of the queue only when no evaluation runs, and the aggregate decides each command alone. So the last evaluation reads
// the latest Forge state, and no evaluation writes its Check over a newer result.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";

/** What a Command or a comment change asks of an evaluation (`ApprovalsAction` of `commands.ts`). */
export const ApprovalsActionSchema = Schema.Union([
	Schema.Struct({ type: Schema.Literal("approve"), commentId: Schema.Number, author: Schema.String, sha: Schema.String }),
	Schema.Struct({ type: Schema.Literal("revoke"), commentId: Schema.Number }),
	Schema.Struct({ type: Schema.Literal("rerun"), sha: Schema.optional(Schema.String) }),
	Schema.Struct({
		type: Schema.Literal("resolve"),
		ids: Schema.Array(Schema.String),
		author: Schema.String,
		commentId: Schema.optional(Schema.Number),
	}),
]);

/**
 * Why an evaluation runs. `event`: a webhook, a Command, a finished Review or Classifier run, a `max_age` that ran
 * out, or another pull request (Withheld). `policy-wait`: a Policy change Run (`run`) sets the Check to wait.
 * `policy-change`: the Policy change Run evaluates the pull request again; it waits for the result before it goes on.
 */
export const ApprovalsCause = Schema.Union([
	Schema.Struct({ type: Schema.Literal("event"), action: Schema.optional(ApprovalsActionSchema) }),
	Schema.Struct({ type: Schema.Literal("policy-wait"), run: Schema.String, branch: Schema.String }),
	Schema.Struct({ type: Schema.Literal("policy-change"), run: Schema.String, branch: Schema.String, number: Schema.Number }),
]);
export type ApprovalsCause = typeof ApprovalsCause.Type;

/** One request for an evaluation. `run`: the Run name, `owner/repo#n/approvals/<head sha>/<request ID>`. */
export const ApprovalsRequestEntry = Schema.Struct({
	requestId: Schema.String,
	run: Schema.String,
	headSha: Schema.String,
	cause: ApprovalsCause,
});
export type ApprovalsRequestEntry = typeof ApprovalsRequestEntry.Type;

/** How an evaluation ended. `failed`: an error ended it, and it wrote the unfinished result. */
export const EvaluationOutcome = Schema.Literals(["done", "failed"]);
export type EvaluationOutcome = typeof EvaluationOutcome.Type;

/** A head commit that Approvals evaluated, as `open-ship/diff` compares it (`HeadRecord` of `reuse.ts`). */
export const HeadRecord = Schema.Struct({ sha: Schema.String, lines: Schema.String, diff: Schema.NullOr(Schema.String) });
export type HeadRecord = typeof HeadRecord.Type;

/** What counted on a head commit, for `reuse` after the next push (`HeldRecord` of `reuse.ts`). */
export const HeldRecord = Schema.Struct({
	reviews: Schema.Array(Schema.Number),
	comments: Schema.Array(Schema.String),
	answers: Schema.Record(Schema.String, Schema.Struct({ value: Schema.Unknown, hash: Schema.optional(Schema.String) })),
});
export type HeldRecord = typeof HeldRecord.Type;

/** A Seat that an `@open-ship approve` comment fills. `at`: when Open Ship took the Command, for `max_age`. */
export const CommentApproval = Schema.Struct({ author: Schema.String, sha: Schema.String, at: Schema.optional(Schema.Number) });

/** The pull requests that were withheld with this one, and their shared head commit. */
export const WithheldRecord = Schema.Struct({ sha: Schema.String, with: Schema.Array(Schema.Number) });

/** One fact that an evaluation or a Command records. */
export const ApprovalsFact = Schema.Union([
	Schema.Struct({ type: Schema.Literal("comment-approved"), commentId: Schema.String, approval: CommentApproval }),
	Schema.Struct({ type: Schema.Literal("comment-revoked"), commentId: Schema.String }),
	Schema.Struct({ type: Schema.Literal("vouched"), sha: Schema.String }),
	Schema.Struct({ type: Schema.Literal("rerun-requested"), sha: Schema.String, run: Schema.String }),
	Schema.Struct({ type: Schema.Literal("findings-resolved"), ids: Schema.Array(Schema.String), author: Schema.String }),
	Schema.Struct({ type: Schema.Literal("withheld"), withheld: Schema.NullOr(WithheldRecord) }),
	Schema.Struct({ type: Schema.Literal("head-tracked"), head: HeadRecord }),
	Schema.Struct({ type: Schema.Literal("held"), sha: Schema.String, held: HeldRecord }),
	Schema.Struct({ type: Schema.Literal("classifier-run-started"), sha: Schema.String, run: Schema.String }),
]);
export type ApprovalsFact = typeof ApprovalsFact.Type;

export const ApprovalsQueueState = Schema.Struct({
	/** The requests that wait for an evaluation, oldest first. */
	queue: Schema.Array(ApprovalsRequestEntry),
	/** The ID of the request whose evaluation runs; `null` when none runs. */
	evaluating: Schema.NullOr(Schema.String),
	/** The request whose evaluation runs, or ran last. */
	current: Schema.NullOr(ApprovalsRequestEntry),
});
export type ApprovalsQueueState = typeof ApprovalsQueueState.Type;

export const INITIAL_QUEUE: ApprovalsQueueState = { queue: [], evaluating: null, current: null };

export const ApprovalsState = Schema.Struct({
	/** The last head commit evaluated, and the head commit evaluated before each later one, by SHA. */
	evaluated: Schema.NullOr(HeadRecord),
	previous: Schema.Record(Schema.String, HeadRecord),
	/** What counted on each head commit, by SHA. */
	held: Schema.Record(Schema.String, HeldRecord),
	withheld: Schema.NullOr(WithheldRecord),
	/** The Seats of `@open-ship approve` comments, by comment ID. */
	commentApprovals: Schema.Record(Schema.String, CommentApproval),
	/** The fork commits that a maintainer vouched for, as lower-case SHAs. */
	vouched: Schema.Array(Schema.String),
	/** The rerun requests of each head commit (lower-case SHA), by the Run name that took each one. */
	reruns: Schema.Record(Schema.String, Schema.Array(Schema.String)),
	/** Who resolved each Finding ID with `@open-ship approvals resolve`. */
	resolutions: Schema.Record(Schema.String, Schema.Array(Schema.String)),
	/** The custom Classifier runs that evaluations started on each head commit (lower-case SHA). */
	classifierRuns: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});
export type ApprovalsState = typeof ApprovalsState.Type;

export const INITIAL_APPROVALS: ApprovalsState = {
	evaluated: null,
	previous: {},
	held: {},
	withheld: null,
	commentApprovals: {},
	vouched: [],
	reruns: {},
	resolutions: {},
	classifierRuns: {},
};

export class ApprovalsRequested extends Domain.Event("ApprovalsRequested", { request: ApprovalsRequestEntry }) {}
export class EvaluationBegan extends Domain.Event("EvaluationBegan", { request: ApprovalsRequestEntry }) {}
export class ApprovalsEvaluated extends Domain.Event("ApprovalsEvaluated", { request: ApprovalsRequestEntry, outcome: EvaluationOutcome }) {}
/** A fact recorded. A `head-tracked` fact of a new head commit carries the head commit evaluated before it in `previous`. */
export class ApprovalsFactRecorded extends Domain.Event("ApprovalsFactRecorded", {
	fact: ApprovalsFact,
	previous: Schema.NullOr(HeadRecord),
}) {}

/**
 * Ask for an evaluation. A request that waits or runs already records nothing. It never rejects, so a `max_age` that
 * runs out later can schedule it.
 */
export class RequestApprovals extends Domain.Command("RequestApprovals", {
	input: { pullRequest: Schema.String, request: ApprovalsRequestEntry },
	events: [ApprovalsRequested],
}) {}

/** Begin the evaluation of the oldest request, when one waits and no evaluation runs. Otherwise it records nothing. */
export class BeginEvaluation extends Domain.Command("BeginEvaluation", {
	input: { pullRequest: Schema.String },
	events: [EvaluationBegan],
}) {}

/** End the evaluation of the request `requestId`. For a request whose evaluation does not run, it records nothing. */
export class FinishEvaluation extends Domain.Command("FinishEvaluation", {
	input: { pullRequest: Schema.String, requestId: Schema.String, outcome: EvaluationOutcome },
	events: [ApprovalsEvaluated],
}) {}

/** Record a fact of the Approvals of the pull request. */
export class RecordApprovalsFact extends Domain.Command("RecordApprovalsFact", {
	input: { pullRequest: Schema.String, fact: ApprovalsFact },
	events: [ApprovalsFactRecorded],
}) {}

/** Whether the request waits in the queue or runs. */
export function isKnown(state: ApprovalsQueueState, requestId: string): boolean {
	return state.evaluating === requestId || state.queue.some((r) => r.requestId === requestId);
}

/** The head commit evaluated before `head`, when `head` is a new head commit. */
export function previousOf(state: ApprovalsState, fact: ApprovalsFact): HeadRecord | null {
	if (fact.type !== "head-tracked" || state.evaluated === null || state.evaluated.sha === fact.head.sha) return null;
	return state.evaluated;
}

/** The state after a fact. */
export function withFact(state: ApprovalsState, fact: ApprovalsFact, previous: HeadRecord | null): ApprovalsState {
	switch (fact.type) {
		case "comment-approved":
			return { ...state, commentApprovals: { ...state.commentApprovals, [fact.commentId]: fact.approval } };
		case "comment-revoked": {
			const { [fact.commentId]: _revoked, ...rest } = state.commentApprovals;
			return { ...state, commentApprovals: rest };
		}
		case "vouched":
			return state.vouched.includes(fact.sha) ? state : { ...state, vouched: [...state.vouched, fact.sha] };
		case "rerun-requested": {
			const runs = state.reruns[fact.sha] ?? [];
			return runs.includes(fact.run) ? state : { ...state, reruns: { ...state.reruns, [fact.sha]: [...runs, fact.run] } };
		}
		case "findings-resolved": {
			const resolutions = { ...state.resolutions };
			for (const id of fact.ids) {
				const by = resolutions[id] ?? [];
				if (!by.some((login) => login.toLowerCase() === fact.author.toLowerCase())) resolutions[id] = [...by, fact.author];
			}
			return { ...state, resolutions };
		}
		case "withheld":
			return { ...state, withheld: fact.withheld };
		case "head-tracked":
			if (state.evaluated?.sha === fact.head.sha) return state;
			return {
				...state,
				evaluated: fact.head,
				previous: previous === null ? state.previous : { ...state.previous, [fact.head.sha]: previous },
			};
		case "held":
			return { ...state, held: { ...state.held, [fact.sha]: fact.held } };
		case "classifier-run-started": {
			const runs = state.classifierRuns[fact.sha] ?? [];
			return runs.includes(fact.run) ? state : { ...state, classifierRuns: { ...state.classifierRuns, [fact.sha]: [...runs, fact.run] } };
		}
	}
}

/** The oldest request of the queue; `null` when none waits. */
export function oldestOf(state: ApprovalsQueueState): ApprovalsRequestEntry | null {
	return state.queue[0] ?? null;
}

/** The state with the request at the end of the queue. */
export function withRequest(state: ApprovalsQueueState, request: ApprovalsRequestEntry): ApprovalsQueueState {
	return { ...state, queue: [...state.queue, request] };
}

/** The state with the evaluation of the oldest request begun. */
export function withEvaluation(state: ApprovalsQueueState, request: ApprovalsRequestEntry): ApprovalsQueueState {
	return { ...state, queue: state.queue.slice(1), evaluating: request.requestId, current: request };
}

/** The state with no evaluation that runs. */
export function withoutEvaluation(state: ApprovalsQueueState): ApprovalsQueueState {
	return { ...state, evaluating: null };
}

/**
 * The evaluations of one pull request: the queue of the requests that wait, and the one evaluation that runs. Its id is
 * the id of the pull request aggregate.
 */
export class ApprovalsQueue extends Domain.Aggregate("ApprovalsQueue", {
	id: Schema.String,
	state: ApprovalsQueueState,
	initial: INITIAL_QUEUE,
	commands: [RequestApprovals, BeginEvaluation, FinishEvaluation],
	keyOf: (command) => command.pullRequest,
	decide: {
		RequestApprovals: (state, { request }) => (isKnown(state, request.requestId) ? [] : [new ApprovalsRequested({ request })]),
		BeginEvaluation: (state) => {
			if (state.evaluating !== null) return [];
			const next = oldestOf(state);
			return next === null ? [] : [new EvaluationBegan({ request: next })];
		},
		FinishEvaluation: (state, { requestId, outcome }) => {
			if (state.evaluating !== requestId || state.current === null) return [];
			return [new ApprovalsEvaluated({ request: state.current, outcome })];
		},
	},
	evolve: {
		ApprovalsRequested: (state, { request }) => withRequest(state, request),
		EvaluationBegan: (state, { request }) => withEvaluation(state, request),
		ApprovalsEvaluated: (state) => withoutEvaluation(state),
	},
	transitions: {
		/** An evaluation begins only when none runs: at most one evaluation of a pull request runs at a time. */
		AtMostOneEvaluation: ({ before, events }) => events.every((event) => event._tag !== "EvaluationBegan" || before.evaluating === null),
	},
}) {}

/** The facts that Approvals keeps on one pull request between evaluations. Its id is the id of the pull request aggregate. */
export class PullRequestApprovals extends Domain.Aggregate("PullRequestApprovals", {
	id: Schema.String,
	state: ApprovalsState,
	initial: INITIAL_APPROVALS,
	commands: [RecordApprovalsFact],
	keyOf: (command) => command.pullRequest,
	decide: {
		RecordApprovalsFact: (state, { fact }) => [new ApprovalsFactRecorded({ fact, previous: previousOf(state, fact) })],
	},
	evolve: {
		ApprovalsFactRecorded: (state, { fact, previous }) => withFact(state, fact, previous),
	},
}) {}


export class PolicyChangeStarted extends Domain.Event("PolicyChangeStarted", { repo: Schema.String }) {}
export class PolicyChangeEnded extends Domain.Event("PolicyChangeEnded", {}) {}

/**
 * Start the Policy change Run `run` (`<Instance id>/owner/repo/policy-change/<delivery ID>`) of the Repo `repo`
 * (`owner/repo`). A Run that started before records nothing, so a redelivered push starts nothing.
 */
export class StartPolicyChange extends Domain.Command("StartPolicyChange", {
	input: { run: Schema.String, repo: Schema.String },
	events: [PolicyChangeStarted],
}) {}

/** End the Policy change Run. For a Run that does not run, it records nothing. */
export class EndPolicyChange extends Domain.Command("EndPolicyChange", {
	input: { run: Schema.String },
	events: [PolicyChangeEnded],
}) {}

export const PolicyChangeRunState = Schema.Struct({ status: Schema.Literals(["new", "running", "done"]), repo: Schema.String });

/** One Policy change Run. The `PolicyChange` saga carries it out; the dashboard lists it from these events. */
export class PolicyChangeRun extends Domain.Aggregate("PolicyChangeRun", {
	id: Schema.String,
	state: PolicyChangeRunState,
	initial: { status: "new", repo: "" },
	commands: [StartPolicyChange, EndPolicyChange],
	keyOf: (command) => command.run,
	decide: {
		StartPolicyChange: (state, { repo }) => (state.status === "new" ? [new PolicyChangeStarted({ repo })] : []),
		EndPolicyChange: (state) => (state.status === "running" ? [new PolicyChangeEnded({})] : []),
	},
	evolve: {
		PolicyChangeStarted: (_state, { repo }) => ({ status: "running" as const, repo }),
		PolicyChangeEnded: (state) => ({ ...state, status: "done" as const }),
	},
}) {}

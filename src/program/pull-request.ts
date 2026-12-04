// The pull request aggregate: the Runs of one pull request on the step engine, and the records that they keep. The
// review slice (`review-slice.ts`) holds the facts of its Reviews, such as the last Review and the Review subscription. Its id is the Instance id, a slash and
// `owner/repo#number`, so two Instances on one Instance stack never share one.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { AgentStop } from "./agent-stop.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";
import { decideRequestReview, evolveReview, REVIEW_COMMANDS, reviewDecide, type ReviewRequested, ReviewSlice } from "./review-slice.ts";

/** A JSON value: the input and the state of a Run, and the value of a record. */
const Json = Schema.Unknown;

/** The id of a pull request aggregate: `<Instance id>/<owner>/<repo>#<number>`. */
export const PullRequestId = Schema.String;

/**
 * The id of the pull request aggregate that a Run name or a record key belongs to. Each one starts with
 * `owner/repo#number`, as `owner/repo#12/review/<sha>` does. `undefined` for a key that names no pull request.
 */
export function pullRequestOf(instance: InstanceId, key: string): string | undefined {
	const match = /^([^/#\s]+\/[^/#\s]+#\d+)(?:\/|$)/.exec(key);
	return match ? objectKey(instance, match[1]!) : undefined;
}

/**
 * The aggregate that a Run name or a record key belongs to: its pull request, or the Repo for a Run that no one pull
 * request owns, such as a Policy change Run (`owner/repo/policy-change/...`). A Repo has an aggregate of the same kind,
 * with the id `<Instance id>/<owner>/<repo>`. The Merge queue stamps are on the `Repo` aggregate (`repo.ts`).
 */
export function runOwnerOf(instance: InstanceId, key: string): string | undefined {
	const pullRequest = pullRequestOf(instance, key);
	if (pullRequest !== undefined) return pullRequest;
	const match = /^([^/#\s]+\/[^/#\s]+)\//.exec(key);
	return match ? objectKey(instance, match[1]!) : undefined;
}

/**
 * A step that sleeps before the next one: until a time on the Instance clock (epoch milliseconds), or until an event
 * wakes it when it has no `until`.
 */
const Sleep = Schema.Struct({ until: Schema.optional(Schema.Number) });

/** How a Run ended. `stopped`: a Spend limit or a refused payment ended it before its last step. */
export const RunOutcome = Schema.Literals(["done", "failed", "stopped"]);

const Run = Schema.Struct({
	/** The Durable workflow that the Run carries out, by name. */
	workflow: Schema.String,
	input: Json,
	/** What pays for the model calls of the Run, decided when it started. */
	paidBy: Json,
	/** The step that runs next, and the state that it gets. */
	phase: Schema.String,
	state: Json,
	/** How many steps the Run has recorded. A step result for another count comes from a step that ran twice. */
	steps: Schema.Number,
	status: Schema.Literals(["running", "done", "failed", "stopped"]),
	/** The Run sleeps before its next step. */
	sleep: Schema.optional(Sleep),
	/** The events that a signal sent to the Run and that no step took yet, oldest first. */
	inbox: Schema.optional(Schema.Array(Json)),
	/**
	 * The agents of the current step whose model provider refused a call with HTTP 402, by agent key: their sessions sent
	 * `RefusePayment`. The next step starts with none.
	 */
	refused: Schema.optional(Schema.Array(Schema.String)),
	/** Why each agent of the Run that ended with no output stopped, by agent key: its session sent `AgentStopped`. */
	stops: Schema.optional(Schema.Record(Schema.String, AgentStop)),
	/** When the Run started and ended, in epoch milliseconds on the Instance clock. A Run that an earlier version stored has neither. */
	startedAt: Schema.optional(Schema.Number),
	endedAt: Schema.optional(Schema.Number),
});

export const PullRequestState = Schema.Struct({
	/** The request IDs (webhook deliveries) that started a Run in the last `REQUEST_RETENTION_MS`. */
	requests: Schema.Array(Schema.String),
	/** When each request ID in `requests` started its Run, in epoch milliseconds on the Instance clock. */
	requestTimes: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
	/** Every Run of the pull request, by Run name. */
	runs: Schema.Record(Schema.String, Run),
	/** For a Run name that started again: how many Runs it has, and the name of the latest (`<name>/<count>`). */
	series: Schema.Record(Schema.String, Schema.Struct({ count: Schema.Number, latest: Schema.String })),
	/** The records of the Reviews, by key. */
	records: Schema.Record(Schema.String, Json),
	/** The signals that reached a Run, as `<run>:<request ID>`, so each request ID reaches a Run once. */
	signals: Schema.optional(Schema.Array(Schema.String)),
	/** The facts of the Reviews of the pull request (`review-slice.ts`). */
	review: Schema.optional(ReviewSlice),
});
export type PullRequestState = typeof PullRequestState.Type;

export const INITIAL_STATE: PullRequestState = { requests: [], runs: {}, series: {}, records: {} };

export class RunStarted extends Domain.Event("RunStarted", {
	run: Schema.String,
	requestId: Schema.String,
	/** The Run name that a person asked for again, and the number of this Run of it. */
	again: Schema.optional(Schema.Struct({ name: Schema.String, count: Schema.Number })),
	workflow: Schema.String,
	phase: Schema.String,
	input: Json,
	paidBy: Json,
	at: Schema.optional(Schema.Number),
}) {}

export class StepRecorded extends Domain.Event("StepRecorded", {
	run: Schema.String,
	steps: Schema.Number,
	phase: Schema.String,
	state: Json,
	/** How many events of the inbox the step took. */
	taken: Schema.optional(Schema.Number),
	sleep: Schema.optional(Sleep),
}) {}

/**
 * A signal put an event in the inbox of a running Run, after its step number `steps`. `woke`: the Run slept, and the
 * signal woke it, so its next step runs now.
 */
export class RunSignalled extends Domain.Event("RunSignalled", {
	run: Schema.String,
	requestId: Schema.String,
	event: Json,
	steps: Schema.Number,
	woke: Schema.Boolean,
}) {}

/** A Run woke at its step: its next step runs now. */
export class RunWoke extends Domain.Event("RunWoke", { run: Schema.String, steps: Schema.Number }) {}

export class RunEnded extends Domain.Event("RunEnded", { run: Schema.String, outcome: RunOutcome, at: Schema.optional(Schema.Number) }) {}

export class RecordWritten extends Domain.Event("RecordWritten", { key: Schema.String, value: Json }) {}

/** The model provider refused a call of the session of agent `agent` with HTTP 402: the account that pays is at its limit. */
export class PaymentRefused extends Domain.Event("PaymentRefused", { run: Schema.String, agent: Schema.String }) {}

/** The session of agent `agent` stopped with no output, for the reason in `stop`. */
export class AgentStopRecorded extends Domain.Event("AgentStopRecorded", { run: Schema.String, agent: Schema.String, stop: AgentStop }) {}

/** The request ID started a Run before: GitHub delivered the webhook again. */
export class DuplicateRequest extends Domain.Rejection("DuplicateRequest") {}
/** A Run of this name exists, and the request does not ask for another. */
export class RunExists extends Domain.Rejection("RunExists") {}
/** The latest Run of this name still runs. */
export class RunActive extends Domain.Rejection("RunActive") {}
/** The Run ended, or the step was recorded before: a step that runs again after a restart records nothing. */
export class StaleStep extends Domain.Rejection("StaleStep") {}

/**
 * Start a Run of a Durable workflow. `again: "never"`: a Run of this name that exists blocks the start. `"when-idle"`:
 * when every earlier Run of the name has ended, start another one, named `<name>/2` and so on.
 */
export class StartRun extends Domain.Command("StartRun", {
	input: {
		pullRequest: PullRequestId,
		name: Schema.String,
		requestId: Schema.String,
		again: Schema.Literals(["never", "when-idle"]),
		workflow: Schema.String,
		phase: Schema.String,
		input: Json,
		paidBy: Json,
		/** The time of the start on the Instance clock, which the dashboard shows. */
		at: Schema.optional(Schema.Number),
	},
	events: [RunStarted],
	rejects: [DuplicateRequest, RunExists, RunActive],
	reply: { run: Schema.String },
}) {}

/** Record the result of the step that ran after `steps` steps: the next step, its state, and the sleep before it. */
export class RecordStep extends Domain.Command("RecordStep", {
	input: {
		pullRequest: PullRequestId,
		run: Schema.String,
		steps: Schema.Number,
		phase: Schema.String,
		state: Json,
		taken: Schema.optional(Schema.Number),
		sleep: Schema.optional(Sleep),
	},
	events: [StepRecorded],
	rejects: [StaleStep],
}) {}

/**
 * Wake the Run after `steps` steps: its next step runs again. It is sent at the time that a sleep ends, or for a Run
 * whose step a stop of its host cut off. It never rejects, so it can be scheduled: for a Run that moved on or ended,
 * it records nothing.
 */
export class WakeRun extends Domain.Command("WakeRun", {
	input: { pullRequest: PullRequestId, run: Schema.String, steps: Schema.Number },
	events: [RunWoke],
}) {}

/**
 * Send an event to the running Run of the name (the latest Run of its series), and wake it when it sleeps. Each request
 * ID reaches a Run once. `delivered` is false when no Run of the name runs or the request ID reached it before.
 */
export class SignalRun extends Domain.Command("SignalRun", {
	input: { pullRequest: PullRequestId, name: Schema.String, requestId: Schema.String, event: Json },
	events: [RunSignalled],
	reply: { delivered: Schema.Boolean },
}) {}

/** End the Run after its step number `steps`. */
export class EndRun extends Domain.Command("EndRun", {
	input: { pullRequest: PullRequestId, run: Schema.String, steps: Schema.Number, outcome: RunOutcome, at: Schema.optional(Schema.Number) },
	events: [RunEnded],
	rejects: [StaleStep],
}) {}

/**
 * The model provider refused a call of an agent session with HTTP 402. The session sends it with its own key (the Run
 * name and the agent key), and the Run stops on it when the session ends with no output. For a Run that does not run, it
 * records nothing.
 */
export class RefusePayment extends Domain.Command("RefusePayment", {
	input: { pullRequest: PullRequestId, run: Schema.String, agent: Schema.String },
	events: [PaymentRefused],
}) {}

/**
 * An agent session stopped with no output: a Spend limit, its cost budget, a failed model call, or a Forge it could not
 * read. The model of the session sends it with its own key (the Run name and the agent key) before it ends the session.
 * The Run reads the stop here when the session ends with no output. For a Run that does not run, it records nothing.
 */
export class AgentStopped extends Domain.Command("AgentStopped", {
	input: { pullRequest: PullRequestId, run: Schema.String, agent: Schema.String, stop: AgentStop },
	events: [AgentStopRecorded],
}) {}

export class WriteRecord extends Domain.Command("WriteRecord", {
	input: { pullRequest: PullRequestId, key: Schema.String, value: Json },
	events: [RecordWritten],
}) {}

/**
 * How long a request ID blocks a second start: 30 days, longer than GitHub keeps a webhook delivery that it can send
 * again. After that, the same delivery ID is a new request.
 */
export const REQUEST_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Whether the request ID started a Run before, inside the retention window that ends at `at` (no time: at any time). */
export function handledBefore(handled: readonly string[], times: Readonly<Record<string, number>> | undefined, requestId: string, at: number | undefined): boolean {
	if (!handled.includes(requestId)) return false;
	const time = times?.[requestId];
	return time === undefined || at === undefined || at - time < REQUEST_RETENTION_MS;
}

/** The request IDs and their times, without the ones that are older than the retention window that ends at `at`. */
export function keepRecent(handled: readonly string[], times: Readonly<Record<string, number>> | undefined, at: number | undefined) {
	if (at === undefined || times === undefined) return { handled, times };
	const kept = handled.filter((id) => times[id] === undefined || at - times[id]! < REQUEST_RETENTION_MS);
	return { handled: kept, times: Object.fromEntries(Object.entries(times).filter(([id]) => kept.includes(id))) };
}

/** Why a request to start a Run would start nothing; `undefined` when it would start one. */
export function startBlocked(
	state: PullRequestState,
	request: { readonly name: string; readonly requestId: string; readonly again: "never" | "when-idle"; readonly at?: number | undefined },
): "duplicate-request" | "run-exists" | "run-active" | undefined {
	if (handledBefore(state.requests, state.requestTimes, request.requestId, request.at)) return "duplicate-request";
	if (state.runs[request.name] === undefined) return undefined;
	if (request.again !== "when-idle") return "run-exists";
	const latest = state.series[request.name]?.latest ?? request.name;
	return state.runs[latest]?.status === "running" ? "run-active" : undefined;
}

/** The Run that a signal to `name` reaches: the latest Run of its series. */
export function latestRun(state: PullRequestState, name: string): string {
	return state.series[name]?.latest ?? name;
}

/** The key that records that a signal with this request ID reached the Run. */
function signalKey(run: string, requestId: string): string {
	return `${run}:${requestId}`;
}

/** A step result or an end of the Run fits only the Run that is running, after exactly `steps` steps. */
function current(state: PullRequestState, run: string, steps: number): boolean {
	const found = state.runs[run];
	return found?.status === "running" && found.steps === steps;
}

export class PullRequest extends Domain.Aggregate("PullRequest", {
	id: PullRequestId,
	state: PullRequestState,
	initial: INITIAL_STATE,
	commands: [StartRun, RecordStep, WakeRun, EndRun, WriteRecord, SignalRun, RefusePayment, AgentStopped, ...REVIEW_COMMANDS],
	keyOf: (command) => command.pullRequest,
	decide: {
		StartRun: (state, command) => {
			const blocked = startBlocked(state, command);
			if (blocked === "duplicate-request") return new DuplicateRequest();
			if (blocked === "run-exists") return new RunExists();
			if (blocked === "run-active") return new RunActive();
			const { requestId, workflow, phase, input, paidBy, at } = command;
			const count = state.runs[command.name] === undefined ? undefined : (state.series[command.name]?.count ?? 1) + 1;
			const run = count === undefined ? command.name : `${command.name}/${count}`;
			return [
				new RunStarted({
					run,
					requestId,
					...(count !== undefined && { again: { name: command.name, count } }),
					workflow,
					phase,
					input,
					paidBy,
					...(at !== undefined && { at }),
				}),
			];
		},
		RecordStep: (state, { run, steps, phase, state: next, taken, sleep }) =>
			current(state, run, steps)
				? [
						new StepRecorded({
							run,
							steps: steps + 1,
							phase,
							state: next,
							...(taken !== undefined && { taken }),
							...(sleep !== undefined && { sleep }),
						}),
					]
				: new StaleStep(),
		SignalRun: (state, { name, requestId, event }) => {
			const run = latestRun(state, name);
			const found = state.runs[run];
			if (found?.status !== "running" || (state.signals ?? []).includes(signalKey(run, requestId))) return [];
			return [new RunSignalled({ run, requestId, event, steps: found.steps, woke: found.sleep !== undefined })];
		},
		WakeRun: (state, { run, steps }) => (current(state, run, steps) ? [new RunWoke({ run, steps })] : []),
		EndRun: (state, { run, steps, outcome, at }) =>
			current(state, run, steps) ? [new RunEnded({ run, outcome, ...(at !== undefined && { at }) })] : new StaleStep(),
		WriteRecord: (_state, { key, value }) => [new RecordWritten({ key, value })],
		RefusePayment: (state, { run, agent }) => (state.runs[run]?.status === "running" ? [new PaymentRefused({ run, agent })] : []),
		AgentStopped: (state, { run, agent, stop }) =>
			state.runs[run]?.status === "running" && state.runs[run]?.stops?.[agent] === undefined ? [new AgentStopRecorded({ run, agent, stop })] : [],
		RequestReview: (state, command) => decideRequestReview(state.review, handledBefore(state.requests, state.requestTimes, command.requestId, command.at ?? undefined), command),
		FinishReview: (state, command) => reviewDecide.FinishReview(state.review, command),
		SetReviewLevel: (state, command) => reviewDecide.SetReviewLevel(state.review, command),
		RecordReviewAnswer: (state, command) => reviewDecide.RecordReviewAnswer(state.review, command),
		SetNewestReview: (state, command) => reviewDecide.SetNewestReview(state.review, command),
		RecordDisprovedThread: (state, command) => reviewDecide.RecordDisprovedThread(state.review, command),
		RecordResolvedThreads: (state, command) => reviewDecide.RecordResolvedThreads(state.review, command),
		SetReviewSubscription: (state, command) => reviewDecide.SetReviewSubscription(state.review, command),
	},
	evolve: {
		RunStarted: (state, event) => {
			// The request IDs older than the retention window go, so a pull request with many deliveries keeps few of them.
			const recent = keepRecent(state.requests.filter((id) => id !== event.requestId), state.requestTimes, event.at);
			return {
				...state,
				requests: [...recent.handled, event.requestId],
				...(event.at !== undefined && { requestTimes: { ...recent.times, [event.requestId]: event.at } }),
				runs: {
					...state.runs,
					[event.run]: {
						workflow: event.workflow,
						input: event.input,
						paidBy: event.paidBy,
						phase: event.phase,
						state: null,
						steps: 0,
						status: "running" as const,
						...(event.at !== undefined && { startedAt: event.at }),
					},
				},
				series: event.again ? { ...state.series, [event.again.name]: { count: event.again.count, latest: event.run } } : state.series,
			};
		},
		StepRecorded: (state, event) => {
			const run = state.runs[event.run];
			if (!run) return state;
			const { sleep: _slept, refused: _refused, ...rest } = run;
			const inbox = (run.inbox ?? []).slice(event.taken ?? 0);
			const next = { ...rest, phase: event.phase, state: event.state, steps: event.steps, inbox, ...(event.sleep !== undefined && { sleep: event.sleep }) };
			return { ...state, runs: { ...state.runs, [event.run]: next } };
		},
		RunSignalled: (state, event) => {
			const run = state.runs[event.run];
			if (!run) return state;
			const { sleep: _slept, ...awake } = run;
			const next = { ...(event.woke ? awake : run), inbox: [...(run.inbox ?? []), event.event] };
			return { ...state, signals: [...(state.signals ?? []), signalKey(event.run, event.requestId)], runs: { ...state.runs, [event.run]: next } };
		},
		RunWoke: (state, event) => {
			const run = state.runs[event.run];
			if (!run) return state;
			const { sleep: _slept, ...awake } = run;
			return { ...state, runs: { ...state.runs, [event.run]: awake } };
		},
		RunEnded: (state, event) => {
			const run = state.runs[event.run];
			if (!run) return state;
			return { ...state, runs: { ...state.runs, [event.run]: { ...run, status: event.outcome, ...(event.at !== undefined && { endedAt: event.at }) } } };
		},
		RecordWritten: (state, event) => ({ ...state, records: { ...state.records, [event.key]: event.value } }),
		AgentStopRecorded: (state, event) => {
			const run = state.runs[event.run];
			if (!run) return state;
			return { ...state, runs: { ...state.runs, [event.run]: { ...run, stops: { ...run.stops, [event.agent]: event.stop } } } };
		},
		ReviewRequested: (state, event) => {
			const recent = keepRecent(state.requests.filter((id) => id !== event.requestId), state.requestTimes, event.at ?? undefined);
			return {
				...state,
				requests: [...recent.handled, event.requestId],
				...(event.at !== null && { requestTimes: { ...recent.times, [event.requestId]: event.at } }),
				review: evolveReview(state.review, event),
			};
		},
		ReviewFinished: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ReviewLevelSet: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ReviewAnswered: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		NewestReviewSet: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ThreadDisproved: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ReviewThreadsResolved: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ReviewSubscriptionSet: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		PaymentRefused: (state, event) => {
			const run = state.runs[event.run];
			if (!run || run.refused?.includes(event.agent)) return state;
			return { ...state, runs: { ...state.runs, [event.run]: { ...run, refused: [...(run.refused ?? []), event.agent] } } };
		},
	},
	reply: {
		StartRun: (_state, events) => ({ run: events.find((e): e is RunStarted => e._tag === "RunStarted")?.run ?? "" }),
		SignalRun: (_state, events) => ({ delivered: events.length > 0 }),
		RequestReview: (_state, events) => ({ run: events.find((e): e is ReviewRequested => e._tag === "ReviewRequested")?.run ?? "" }),
	},
}) {}

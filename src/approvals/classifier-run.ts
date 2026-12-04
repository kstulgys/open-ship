// A Classifier run as Domain aggregates. `ClassifierRun` (id: the Instance id, a slash and the Run name) holds one run:
// what it asks, who pays, what its tools staged to post, what its agent session told it (a 402, a stop), and its
// result. The `RunClassifier` saga carries the run out (`classifier-sagas.ts`), and `RecordClassifierResult` ends it.
// `ClassifierFindings` (id: the Instance id, a slash and `owner/repo#n/classifier-findings/<call>`) holds the Findings
// that a Classifier posted on a pull request for one set of input values, across its runs.
import * as Domain from "@alchemy.run/domain";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { AgentStop } from "../program/agent-stop.ts";
import { SEVERITIES } from "../review/findings.ts";

/** The id of a `ClassifierRun` aggregate: `<Instance id>/<Run name>`. */
export const ClassifierRunId = Schema.String;

/** What a Classifier run stores for a head commit (`ClassifierResult` of `classifiers.ts`). */
export const ClassifierResultSchema = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("answered"),
		outputs: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number])),
		payerLine: Schema.optional(Schema.String),
		at: Schema.optional(Schema.Number),
		findingsTool: Schema.optional(Schema.Boolean),
	}),
	Schema.Struct({ status: Schema.Literals(["error", "incomplete"]), reason: Schema.String }),
]);

/** A Finding that a Classifier posted on a pull request, and whether the Classifier keeps it open. */
export const ClassifierFinding = Schema.Struct({
	id: Schema.String,
	path: Schema.String,
	line: Schema.Number,
	severity: Schema.Literals(SEVERITIES),
	body: Schema.String,
	open: Schema.Boolean,
});

/** What the tools of a run staged to post when the model is done. */
export const StagedPosts = Schema.Struct({
	posts: Schema.Array(ClassifierFinding),
	resolve: Schema.Array(Schema.String),
	reopen: Schema.Array(Schema.String),
	comment: Schema.optional(Schema.String),
});
export type StagedPosts = typeof StagedPosts.Type;

/**
 * What the run asked of its agent: the Model role, the cost budget, the instructions and the turn limit reach the model
 * of the session; `startedAt` starts the time budget, so a restart keeps it. `output`, `checkout` and `tools` find the
 * session for the live view.
 */
export const ClassifierAsk = Schema.Struct({
	role: Schema.String,
	costUsd: Schema.Number,
	instructions: Schema.String,
	maxTurns: Schema.optional(Schema.Number),
	startedAt: Schema.Number,
	output: Schema.String,
	checkout: Schema.optional(Schema.String),
	tools: Schema.optional(Schema.Array(Schema.String)),
});
export type ClassifierAsk = typeof ClassifierAsk.Type;

/** How a run ended. `stopped`: a Spend limit, a 402 or a Payer problem stopped it before it answered. */
export const ClassifierRunOutcome = Schema.Literals(["done", "failed", "stopped"]);

export const ClassifierRunState = Schema.Struct({
	status: Schema.Literals(["None", "Running", "Ended"]),
	/** The Run name: `owner/repo#n/classifier/<name>/<sha>/<hash>[/<inputs>][/rerun-k]`. */
	run: Schema.String,
	/** The pull request: `owner/repo#n`. */
	pullRequest: Schema.String,
	headSha: Schema.String,
	/** What the run asks (`ClassifierInput` of `classifiers.ts`), as JSON. */
	input: Schema.Unknown,
	/** What pays for the model calls, decided before the start. */
	paidBy: Schema.Unknown,
	startedAt: Schema.NullOr(Schema.Number),
	endedAt: Schema.NullOr(Schema.Number),
	outcome: Schema.NullOr(ClassifierRunOutcome),
	result: Schema.NullOr(ClassifierResultSchema),
	staged: Schema.NullOr(StagedPosts),
	asked: Schema.NullOr(ClassifierAsk),
	/** The model provider refused a call of the session with HTTP 402. */
	refused: Schema.Boolean,
	/** Why the session ended with no output, as it told the run. */
	stop: Schema.NullOr(AgentStop),
});
export type ClassifierRunState = typeof ClassifierRunState.Type;

export const INITIAL_CLASSIFIER_RUN: ClassifierRunState = {
	status: "None",
	run: "",
	pullRequest: "",
	headSha: "",
	input: null,
	paidBy: null,
	startedAt: null,
	endedAt: null,
	outcome: null,
	result: null,
	staged: null,
	asked: null,
	refused: false,
	stop: null,
};

export class ClassifierRunStarted extends Domain.Event("ClassifierRunStarted", {
	run: Schema.String,
	pullRequest: Schema.String,
	headSha: Schema.String,
	input: Schema.Unknown,
	paidBy: Schema.Unknown,
	at: Schema.Number,
}) {}
export class ClassifierAgentAsked extends Domain.Event("ClassifierAgentAsked", { asked: ClassifierAsk }) {}
export class ClassifierPostsStaged extends Domain.Event("ClassifierPostsStaged", { staged: StagedPosts }) {}
export class ClassifierPaymentRefused extends Domain.Event("ClassifierPaymentRefused", {}) {}
export class ClassifierAgentStopped extends Domain.Event("ClassifierAgentStopped", { stop: AgentStop }) {}
export class ClassifierResultRecorded extends Domain.Event("ClassifierResultRecorded", {
	outcome: ClassifierRunOutcome,
	result: Schema.NullOr(ClassifierResultSchema),
	at: Schema.Number,
}) {}

/** A run of this name exists: the start comes again (a redelivery, a second evaluation of the same head commit). */
export class ClassifierRunExists extends Domain.Rejection("ClassifierRunExists") {}

/** Start a Classifier run. The Payer is decided before, so a replay does not change it. */
export class StartClassifierRun extends Domain.Command("StartClassifierRun", {
	input: {
		run: ClassifierRunId,
		name: Schema.String,
		pullRequest: Schema.String,
		headSha: Schema.String,
		input: Schema.Unknown,
		paidBy: Schema.Unknown,
	},
	events: [ClassifierRunStarted],
	rejects: [ClassifierRunExists],
}) {}

/** Keep what the run asks of its agent. The first ask stays, so the time budget runs from the first call. */
export class AskClassifierAgent extends Domain.Command("AskClassifierAgent", {
	input: { run: ClassifierRunId, asked: ClassifierAsk },
	events: [ClassifierAgentAsked],
}) {}

/** Replace what the tools of the run staged to post. */
export class StageClassifierPosts extends Domain.Command("StageClassifierPosts", {
	input: { run: ClassifierRunId, staged: StagedPosts },
	events: [ClassifierPostsStaged],
}) {}

/** The model provider refused a call of the session of the run with HTTP 402. */
export class RefuseClassifierPayment extends Domain.Command("RefuseClassifierPayment", {
	input: { run: ClassifierRunId },
	events: [ClassifierPaymentRefused],
}) {}

/** The session of the run stops with no output, and says why. */
export class StopClassifierAgent extends Domain.Command("StopClassifierAgent", {
	input: { run: ClassifierRunId, stop: AgentStop },
	events: [ClassifierAgentStopped],
}) {}

/** The result of the run, which ends it. `null`: the run ended with no result (no access to the Forge). */
export class RecordClassifierResult extends Domain.Command("RecordClassifierResult", {
	input: { run: ClassifierRunId, outcome: ClassifierRunOutcome, result: Schema.NullOr(ClassifierResultSchema) },
	events: [ClassifierResultRecorded],
}) {}

const millis = (now: DateTime.Utc) => DateTime.toEpochMillis(now);

export class ClassifierRun extends Domain.Aggregate("ClassifierRun", {
	id: ClassifierRunId,
	state: ClassifierRunState,
	initial: INITIAL_CLASSIFIER_RUN,
	commands: [StartClassifierRun, AskClassifierAgent, StageClassifierPosts, RefuseClassifierPayment, StopClassifierAgent, RecordClassifierResult],
	keyOf: (command) => command.run,
	decide: {
		StartClassifierRun: (state, { name, pullRequest, headSha, input, paidBy }, { now }) =>
			state.status === "None" ? [new ClassifierRunStarted({ run: name, pullRequest, headSha, input, paidBy, at: millis(now) })] : new ClassifierRunExists(),
		AskClassifierAgent: (state, { asked }) => (state.status === "Running" && state.asked === null ? [new ClassifierAgentAsked({ asked })] : []),
		StageClassifierPosts: (state, { staged }) => (state.status === "Running" ? [new ClassifierPostsStaged({ staged })] : []),
		RefuseClassifierPayment: (state) => (state.status === "Running" && !state.refused ? [new ClassifierPaymentRefused({})] : []),
		StopClassifierAgent: (state, { stop }) => (state.status === "Running" ? [new ClassifierAgentStopped({ stop })] : []),
		RecordClassifierResult: (state, { outcome, result }, { now }) =>
			state.status === "Running" ? [new ClassifierResultRecorded({ outcome, result, at: millis(now) })] : [],
	},
	evolve: {
		ClassifierRunStarted: (state, { run, pullRequest, headSha, input, paidBy, at }) => ({
			...state,
			status: "Running" as const,
			run,
			pullRequest,
			headSha,
			input,
			paidBy,
			startedAt: at,
		}),
		ClassifierAgentAsked: (state, { asked }) => ({ ...state, asked }),
		ClassifierPostsStaged: (state, { staged }) => ({ ...state, staged }),
		ClassifierPaymentRefused: (state) => ({ ...state, refused: true }),
		ClassifierAgentStopped: (state, { stop }) => ({ ...state, stop }),
		ClassifierResultRecorded: (state, { outcome, result, at }) => ({ ...state, status: "Ended" as const, outcome, result, endedAt: at }),
	},
}) {}

/** The id of a `ClassifierFindings` aggregate: `<Instance id>/owner/repo#n/classifier-findings/<call>`. */
export const ClassifierFindingsId = Schema.String;

export class ClassifierFindingsRecorded extends Domain.Event("ClassifierFindingsRecorded", { findings: Schema.Array(ClassifierFinding) }) {}

/** The Findings of the Classifier after a run posted what its tools staged, oldest first. */
export class RecordClassifierFindings extends Domain.Command("RecordClassifierFindings", {
	input: { list: ClassifierFindingsId, findings: Schema.Array(ClassifierFinding) },
	events: [ClassifierFindingsRecorded],
}) {}

export class ClassifierFindings extends Domain.Aggregate("ClassifierFindings", {
	id: ClassifierFindingsId,
	state: Schema.Struct({ findings: Schema.NullOr(Schema.Array(ClassifierFinding)) }),
	initial: { findings: null },
	commands: [RecordClassifierFindings],
	keyOf: (command) => command.list,
	decide: { RecordClassifierFindings: (_state, { findings }) => [new ClassifierFindingsRecorded({ findings })] },
	evolve: { ClassifierFindingsRecorded: (_state, { findings }) => ({ findings }) },
}) {}

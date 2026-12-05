// The Steward session of a pull request as a Domain aggregate. It holds the session that runs now (or ran last), the
// work of its next round, the events that came while a step ran, and what a round keeps for its tools. A session is a
// state machine: the StewardWork policy starts one short saga for each step that the status names, and the step
// reports back with `RecordStewardStep`. A session that waits has a scheduled deadline: `EndIdleStewardSession` after 7 days with
// no activity, and `RecheckStewardMergeable` while the Forge computes whether the pull request conflicts.
//
// The id is the Instance id, a slash and `owner/repo#number`. Each session of the pull request has its own Run name:
// `owner/repo#n/steward`, then `owner/repo#n/steward/2`, and so on.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import {
	EnvironmentDescriptorSchema,
	INITIAL_WORK,
	SessionStatus,
	type StewardEvent,
	StewardEventSchema,
	type StepOutcome,
	StewardStop,
	StewardWork,
	idleWork,
	inboxAfter,
	queued,
	recheckWork,
	SessionOutcome,
	statusAfter,
	StepNext,
	stepWork,
	wakeWork,
} from "../steward/session-state.ts";
import { AgentStop } from "./agent-stop.ts";
import { hasRerun, withAgent, withRefused, withRerun, withSetupScript, withStop } from "./steward-session-lists.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";

/** The id of the Steward session of a pull request: `<Instance id>/<owner>/<repo>#<number>`. */
export function stewardSessionId(instance: InstanceId, repo: string, number: number): string {
	return objectKey(instance, `${repo}#${number}`);
}

/** The Run name of session `number` of a pull request whose first session is `base`. */
export function sessionRunName(base: string, number: number): string {
	return number <= 1 ? base : `${base}/${number}`;
}

/** The pull request of a session, and its base branch, where the Repo config with the Spend limits is read. */
/** The Run kind of a Steward session, as the dashboard and its URLs name it. */
export const STEWARD_KIND = "openship.steward";

export const SessionInput = Schema.Struct({ owner: Schema.String, repo: Schema.String, number: Schema.Int, baseRef: Schema.String });
export type SessionInput = typeof SessionInput.Type;

/** What pays for the model calls of a session, as `PaidBy` of the Models module gives it. */
export const PaidBySchema = Schema.Union([
	Schema.Struct({ type: Schema.Literal("instance") }),
	Schema.Struct({ type: Schema.Literal("personal"), login: Schema.String, provider: Schema.String, fallbackPayer: Schema.optional(Schema.Literal(true)) }),
	Schema.Struct({
		type: Schema.Literal("none"),
		payer: Schema.optional(Schema.String),
		role: Schema.optional(Schema.String),
		provider: Schema.optional(Schema.String),
		fallbackPayer: Schema.optional(Schema.Literal(true)),
	}),
]);

/** What the push tool reads and updates: the pull request and the head commit that the next push builds on. */
export const RoundScope = Schema.Struct({
	owner: Schema.String,
	repo: Schema.String,
	number: Schema.Int,
	headRef: Schema.String,
	headSha: Schema.String,
	sandboxId: Schema.String,
	/** Names the round in the markers of push comments. */
	runName: Schema.String,
	/** The Run name of the session: a tool refuses when this session has ended. */
	session: Schema.String,
	/** Files with merge conflicts when the round started. A push that leaves a conflict marker in them is refused. */
	conflictFiles: Schema.optional(Schema.Array(Schema.String)),
	/** The review comments of the round, by comment ID: the comment that a reply goes to. */
	replyTo: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
	/** The payer line of the session, for the push comment. */
	payerLine: Schema.optional(Schema.String),
});
export type RoundScope = typeof RoundScope.Type;

/**
 * The round that runs: its agent key, what its model is asked (the Model role, the instructions and the turn limit),
 * the Sandbox that its tools act in, and the scope of its host tools.
 */
export const RoundRecord = Schema.Struct({
	key: Schema.String,
	role: Schema.String,
	instructions: Schema.String,
	maxTurns: Schema.optional(Schema.Number),
	sandboxId: Schema.String,
	environment: EnvironmentDescriptorSchema,
	scope: RoundScope,
});
export type RoundRecord = typeof RoundRecord.Type;

/** The setup script of one round: the exit code, the duration and the end of the output, with the values hidden. */
export const SetupScriptRun = Schema.Struct({ round: Schema.Int, exitCode: Schema.Number, durationMs: Schema.Number, output: Schema.String });

/** A failed job that a round ran again on a head commit. Each job runs again once for each head commit. */
const Rerun = Schema.Struct({ headSha: Schema.String, check: Schema.String, jobId: Schema.Number });

const Outcome = SessionOutcome;

export const StewardSessionState = Schema.Struct({
	/** The number of the session that runs or ran last; 0 before the first one. */
	session: Schema.Int,
	/** The Run name of that session. */
	run: Schema.String,
	status: SessionStatus,
	/** The number of the step that runs, or of the next one. */
	step: Schema.Int,
	input: SessionInput,
	paidBy: PaidBySchema,
	startedAt: Schema.NullOr(Schema.Number),
	endedAt: Schema.NullOr(Schema.Number),
	outcome: Schema.NullOr(Outcome),
	work: StewardWork,
	/** The session that waits ends at this time on the Instance clock unless an event comes first (`work.idleUntil`). */
	idleUntil: Schema.Number,
	/** The session that waits looks again at this time, while the Forge computes whether the pull request conflicts. */
	recheckAt: Schema.NullOr(Schema.Number),
	/** The events that came while a step ran, oldest first. The next wait takes them. */
	inbox: Schema.Array(StewardEventSchema),
	/** A person stopped the session, or its pull request closed: no tool of a round may act any more. */
	stopped: Schema.Boolean,
	/**
	 * Why a push no longer starts a session on the pull request: `started` when a push started one already, `stopped`
	 * when a person stopped a session. `null` when a push may start one.
	 */
	pushStart: Schema.NullOr(Schema.Literals(["started", "stopped"])),
	round: Schema.NullOr(RoundRecord),
	/** The rounds of the session, for the live view: their agent keys and Model roles. */
	agents: Schema.Array(Schema.Struct({ key: Schema.String, role: Schema.String })),
	/** Why the session of a round ended with no output (`AgentStopped`), and the rounds whose model call got a 402. */
	stops: Schema.Array(Schema.Struct({ key: Schema.String, stop: AgentStop })),
	refused: Schema.Array(Schema.String),
	setupScripts: Schema.Array(SetupScriptRun),
	reruns: Schema.Array(Rerun),
});
export type StewardSessionState = typeof StewardSessionState.Type;

const NO_INPUT: SessionInput = { owner: "", repo: "", number: 0, baseRef: "" };

const Id = { session: Schema.String };

export class StewardSessionStarted extends Domain.Event("StewardSessionStarted", {
	number: Schema.Int,
	run: Schema.String,
	input: SessionInput,
	paidBy: PaidBySchema,
	at: Schema.Number,
	pushStart: Schema.NullOr(Schema.Literals(["started", "stopped"])),
}) {}
export class StewardEventQueued extends Domain.Event("StewardEventQueued", { run: Schema.String, inbox: Schema.Array(StewardEventSchema), stopped: Schema.Boolean }) {}
export class StewardPushStartStopped extends Domain.Event("StewardPushStartStopped", {}) {}
/** A session that waited woke: an event, its idle deadline or a merge recheck started its next step. */
export class StewardSessionWoke extends Domain.Event("StewardSessionWoke", {
	run: Schema.String,
	step: Schema.Int,
	status: SessionStatus,
	work: StewardWork,
	stopped: Schema.Boolean,
}) {}
export class StewardStepRecorded extends Domain.Event("StewardStepRecorded", {
	run: Schema.String,
	step: Schema.Int,
	status: SessionStatus,
	work: StewardWork,
	idleUntil: Schema.Number,
	recheckAt: Schema.NullOr(Schema.Number),
	inbox: Schema.Array(StewardEventSchema),
}) {}
export class StewardSessionEnded extends Domain.Event("StewardSessionEnded", { run: Schema.String, step: Schema.Int, outcome: Outcome, at: Schema.Number }) {}
export class StewardRoundRecorded extends Domain.Event("StewardRoundRecorded", { round: RoundRecord }) {}
export class StewardRoundScopeUpdated extends Domain.Event("StewardRoundScopeUpdated", { key: Schema.String, scope: RoundScope }) {}
export class StewardSetupScriptRecorded extends Domain.Event("StewardSetupScriptRecorded", { entry: SetupScriptRun }) {}
export class StewardRerunClaimed extends Domain.Event("StewardRerunClaimed", { rerun: Rerun }) {}
export class StewardRerunReleased extends Domain.Event("StewardRerunReleased", { headSha: Schema.String, check: Schema.String }) {}
export class StewardRoundAgentStopped extends Domain.Event("StewardRoundAgentStopped", { key: Schema.String, stop: AgentStop }) {}
export class StewardRoundPaymentRefused extends Domain.Event("StewardRoundPaymentRefused", { key: Schema.String }) {}

/** The command that sends `event` to the session `session`. */
export function receiveEvent(session: string, event: StewardEvent): ReceiveStewardEvent {
	return new ReceiveStewardEvent({ session, events: [event], stop: event.type === "stop" ? event.reason : null });
}

/** The command that records the outcome of step `step` of session `number`. */
export function recordStep(session: string, number: number, step: number, outcome: StepOutcome, at: number): RecordStewardStep {
	return "end" in outcome
		? new RecordStewardStep({ session, number, step, end: outcome.end, next: "end", work: INITIAL_WORK, at })
		: new RecordStewardStep({ session, number, step, end: null, next: outcome.next, work: outcome.work, at });
}

/** A session runs on the pull request: the caller sends the request to it as a `look`. */
export class StewardSessionActive extends Domain.Rejection("StewardSessionActive") {}
/** A push asked for a session, and a push started one before, or a person stopped one. */
export class StewardPushStartUsed extends Domain.Rejection("StewardPushStartUsed") {}
/** No session runs on the pull request, so nothing takes the event. */
export class NoStewardSession extends Domain.Rejection("NoStewardSession") {}

/** Start a session on the pull request, unless one runs. `paidBy` is decided before, so a replay does not change it. */
export class StartStewardSession extends Domain.Command("StartStewardSession", {
	input: { ...Id, base: Schema.String, input: SessionInput, paidBy: PaidBySchema, onPush: Schema.Boolean, at: Schema.Number },
	events: [StewardSessionStarted],
	rejects: [StewardSessionActive, StewardPushStartUsed],
}) {}

/**
 * An event for the session: it wakes a session that waits, and waits in the inbox while a step runs. A stop with no
 * session still keeps a later push from starting one.
 */
export class ReceiveStewardEvent extends Domain.Command("ReceiveStewardEvent", {
	/** `events` holds the one event. `stop`: the reason when it is a stop, else `null` (`receiveEvent` builds both). */
	input: { ...Id, events: Schema.Array(StewardEventSchema), stop: Schema.NullOr(StewardStop) },
	events: [StewardEventQueued, StewardSessionWoke, StewardPushStartStopped],
	rejects: [NoStewardSession],
}) {}

/**
 * The step `step` of session `number` ended: `end` says how the session ended, or `next` names the step that follows
 * with the work it gets. A report for another step changes nothing. `recordStep` builds it from a step outcome.
 */
export class RecordStewardStep extends Domain.Command("RecordStewardStep", {
	input: { ...Id, number: Schema.Int, step: Schema.Int, end: Schema.NullOr(Outcome), next: StepNext, work: StewardWork, at: Schema.Number },
	events: [StewardStepRecorded, StewardSessionEnded],
}) {}

/** The idle deadline of a session that waits: it ends unless an event came after the deadline was set. */
export class EndIdleStewardSession extends Domain.Command("EndIdleStewardSession", {
	input: { ...Id, number: Schema.Int, at: Schema.Number },
	events: [StewardSessionWoke],
}) {}

/** Ask the Forge again whether the pull request conflicts: the session that waits looks again. */
export class RecheckStewardMergeable extends Domain.Command("RecheckStewardMergeable", {
	input: { ...Id, number: Schema.Int, step: Schema.Int },
	events: [StewardSessionWoke],
}) {}

export class RecordStewardRound extends Domain.Command("RecordStewardRound", { input: { ...Id, number: Schema.Int, round: RoundRecord }, events: [StewardRoundRecorded] }) {}
export class UpdateStewardRoundScope extends Domain.Command("UpdateStewardRoundScope", {
	input: { ...Id, key: Schema.String, scope: RoundScope },
	events: [StewardRoundScopeUpdated],
}) {}
export class RecordStewardSetupScript extends Domain.Command("RecordStewardSetupScript", {
	input: { ...Id, number: Schema.Int, entry: SetupScriptRun },
	events: [StewardSetupScriptRecorded],
}) {}
export class ClaimStewardRerun extends Domain.Command("ClaimStewardRerun", { input: { ...Id, rerun: Rerun }, events: [StewardRerunClaimed] }) {}
export class ReleaseStewardRerun extends Domain.Command("ReleaseStewardRerun", {
	input: { ...Id, headSha: Schema.String, check: Schema.String },
	events: [StewardRerunReleased],
}) {}
/** The session of a round tells the session why it ended with no output. */
export class StopStewardRoundAgent extends Domain.Command("StopStewardRoundAgent", { input: { ...Id, key: Schema.String, stop: AgentStop }, events: [StewardRoundAgentStopped] }) {}
/** A model provider refused a model call of a round with HTTP 402. */
export class RefuseStewardRoundPayment extends Domain.Command("RefuseStewardRoundPayment", { input: { ...Id, key: Schema.String }, events: [StewardRoundPaymentRefused] }) {}

/** Whether a step runs in the status: a session in it takes no other step. */
const running = (status: SessionStatus) => status === "Looking" || status === "InRound" || status === "Updating" || status === "Ending";
/** Whether the session waits for an event. */
const waiting = (status: SessionStatus) => status === "Watching" || status === "Paused";

export class StewardSession extends Domain.Aggregate("StewardSession", {
	id: Schema.String,
	state: StewardSessionState,
	initial: {
		session: 0,
		run: "",
		status: "None",
		step: 0,
		input: NO_INPUT,
		paidBy: { type: "instance" },
		startedAt: null,
		endedAt: null,
		outcome: null,
		work: INITIAL_WORK,
		idleUntil: 0,
		recheckAt: null,
		inbox: [],
		stopped: false,
		pushStart: null,
		round: null,
		agents: [],
		stops: [],
		refused: [],
		setupScripts: [],
		reruns: [],
	},
	commands: [
		StartStewardSession,
		ReceiveStewardEvent,
		RecordStewardStep,
		EndIdleStewardSession,
		RecheckStewardMergeable,
		RecordStewardRound,
		UpdateStewardRoundScope,
		RecordStewardSetupScript,
		ClaimStewardRerun,
		ReleaseStewardRerun,
		StopStewardRoundAgent,
		RefuseStewardRoundPayment,
	],
	keyOf: (command) => command.session,
	decide: {
		StartStewardSession: (state, { base, input, paidBy, onPush, at }) => {
			if (state.status !== "None" && state.status !== "Ended") return new StewardSessionActive();
			if (onPush && state.pushStart !== null) return new StewardPushStartUsed();
			const number = state.session + 1;
			return [new StewardSessionStarted({ number, run: sessionRunName(base, number), input, paidBy, at, pushStart: onPush ? "started" : state.pushStart })];
		},
		ReceiveStewardEvent: (state, { events, stop: reason }) => {
			const stop = reason !== null;
			const blocks = stop && reason !== "closed" ? [new StewardPushStartStopped()] : [];
			if (state.status === "None" || state.status === "Ended") return stop ? blocks : new NoStewardSession();
			if (state.status === "Watching" || state.status === "Paused") {
				const work = wakeWork(state.work, events);
				return [...blocks, new StewardSessionWoke({ run: state.run, step: state.step + 1, status: stop ? "Ending" : "Looking", work, stopped: state.stopped || stop })];
			}
			return [...blocks, new StewardEventQueued({ run: state.run, inbox: queued(state.inbox, events), stopped: state.stopped || stop })];
		},
		RecordStewardStep: (state, { number, step, end, next, work, at }) => {
			if (number !== state.session || step !== state.step || !running(state.status)) return [];
			if (end !== null) return [new StewardSessionEnded({ run: state.run, step: state.step + 1, outcome: end, at })];
			return [
				new StewardStepRecorded({
					run: state.run,
					step: state.step + 1,
					status: statusAfter(next, work, state.inbox, state.stopped),
					work: stepWork(next, work, state.inbox),
					idleUntil: work.idleUntil,
					recheckAt: work.recheckAt,
					inbox: inboxAfter(next, state.inbox, state.stopped),
				}),
			];
		},
		EndIdleStewardSession: (state, { number, at }) => {
			if (number !== state.session || !waiting(state.status) || at < state.idleUntil) return [];
			return [new StewardSessionWoke({ run: state.run, step: state.step + 1, status: "Ending", work: idleWork(state.work), stopped: state.stopped })];
		},
		RecheckStewardMergeable: (state, { number, step }) => {
			if (number !== state.session || step !== state.step || state.status !== "Watching" || state.recheckAt === null) return [];
			return [new StewardSessionWoke({ run: state.run, step: state.step + 1, status: "Looking", work: recheckWork(state.work), stopped: state.stopped })];
		},
		RecordStewardRound: (state, { number, round }) => (number === state.session && state.status === "InRound" ? [new StewardRoundRecorded({ round })] : []),
		UpdateStewardRoundScope: (state, { key, scope }) => (state.round !== null && state.round.key === key ? [new StewardRoundScopeUpdated({ key, scope })] : []),
		RecordStewardSetupScript: (state, { number, entry }) => (number === state.session ? [new StewardSetupScriptRecorded({ entry })] : []),
		ClaimStewardRerun: (state, { rerun }) => (hasRerun(state.reruns, rerun.headSha, rerun.check) ? [] : [new StewardRerunClaimed({ rerun })]),
		ReleaseStewardRerun: (_state, { headSha, check }) => [new StewardRerunReleased({ headSha, check })],
		StopStewardRoundAgent: (_state, { key, stop }) => [new StewardRoundAgentStopped({ key, stop })],
		RefuseStewardRoundPayment: (_state, { key }) => [new StewardRoundPaymentRefused({ key })],
	},
	evolve: {
		StewardSessionStarted: (state, { number, run, input, paidBy, at, pushStart }) => ({
			...state,
			session: number,
			run,
			status: "Looking" as const,
			step: 0,
			input,
			paidBy,
			startedAt: at,
			endedAt: null,
			outcome: null,
			work: INITIAL_WORK,
			idleUntil: 0,
			recheckAt: null,
			inbox: [],
			stopped: false,
			pushStart,
			round: null,
			agents: [],
			stops: [],
			refused: [],
			setupScripts: [],
			reruns: [],
		}),
		StewardEventQueued: (state, { inbox, stopped }) => ({ ...state, inbox, stopped }),
		StewardPushStartStopped: (state) => ({ ...state, pushStart: "stopped" as const }),
		StewardSessionWoke: (state, { step, status, work, stopped }) => ({ ...state, step, status, work, stopped, recheckAt: null }),
		StewardStepRecorded: (state, { step, status, work, idleUntil, recheckAt, inbox }) => ({ ...state, step, status, work, idleUntil, recheckAt, inbox, round: null }),
		StewardSessionEnded: (state, { step, outcome, at }) => ({ ...state, step, status: "Ended" as const, outcome, endedAt: at, inbox: [], round: null }),
		StewardRoundRecorded: (state, { round }) => ({
			...state,
			round,
			agents: withAgent(state.agents, round.key, round.role),
			stops: withStop(state.stops, round.key, null),
			refused: withRefused(state.refused, round.key, false),
		}),
		StewardRoundScopeUpdated: (state, { key, scope }) => (state.round !== null && state.round.key === key ? { ...state, round: { ...state.round, scope } } : state),
		StewardSetupScriptRecorded: (state, { entry }) => ({ ...state, setupScripts: withSetupScript(state.setupScripts, entry) }),
		StewardRerunClaimed: (state, { rerun }) => ({ ...state, reruns: withRerun(state.reruns, rerun.headSha, rerun.check, rerun) }),
		StewardRerunReleased: (state, { headSha, check }) => ({ ...state, reruns: withRerun(state.reruns, headSha, check, null) }),
		StewardRoundAgentStopped: (state, { key, stop }) => ({ ...state, stops: withStop(state.stops, key, stop) }),
		StewardRoundPaymentRefused: (state, { key }) => ({ ...state, refused: withRefused(state.refused, key, true) }),
	},
	transitions: {
		/** A session that ended takes no step and changes its status no more. Only a new session starts. */
		NothingAfterEnded: ({ before, after }) =>
			before.status !== "Ended" || after.session !== before.session || (after.status === "Ended" && after.step === before.step),
		/** A step is recorded only while it runs, and only the step that runs. */
		OneStepAtATime: ({ before, events }) =>
			events.every(
				(event) =>
					event._tag !== "StewardStepRecorded" ||
					(event.step === before.step + 1 &&
						(before.status === "Looking" || before.status === "InRound" || before.status === "Updating" || before.status === "Ending")),
			),
		/** A paused session waits: an event starts a look, a stop or the idle deadline ends it. It never starts a round at once. */
		PausedWaits: ({ before, after }) =>
			before.status !== "Paused" ||
			after.session !== before.session ||
			after.status === "Paused" ||
			after.status === "Looking" ||
			after.status === "Ending",
	},
}) {}

// Why an agent session of a saga Run ended with no output. The model of the session sends `StopSession` (a Spend limit,
// its cost budget, a failed model call, a Forge that the Spend check could not read) or `RefuseSessionPayment` (the
// provider refused a call with HTTP 402) before it ends the session. The activity that ran the session reads the stop
// here when the session gives no output. Each session has its own aggregate, keyed by its session key
// (`<Instance id>/<Run name>/<agent key>`), so the aggregate of the Run keeps a fixed shape that the prover can read.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { AgentStop } from "./agent-stop.ts";

export const SessionStopsState = Schema.Struct({
	/** Why the session stopped; `null` while it did not stop. The first stop stays. */
	stop: Schema.NullOr(AgentStop),
	/** The model provider refused a call of the session with HTTP 402. */
	refused: Schema.Boolean,
});
export type SessionStopsState = typeof SessionStopsState.Type;

export class SessionStopped extends Domain.Event("SessionStopped", { stop: AgentStop }) {}
export class SessionPaymentRefused extends Domain.Event("SessionPaymentRefused", {}) {}

/** The session stopped with no output, for the reason in `stop`. A second stop records nothing. */
export class StopSession extends Domain.Command("StopSession", {
	input: { session: Schema.String, stop: AgentStop },
	events: [SessionStopped],
}) {}

/** The model provider refused a call of the session with HTTP 402. */
export class RefuseSessionPayment extends Domain.Command("RefuseSessionPayment", {
	input: { session: Schema.String },
	events: [SessionPaymentRefused],
}) {}

export class SessionStops extends Domain.Aggregate("SessionStops", {
	id: Schema.String,
	state: SessionStopsState,
	initial: { stop: null, refused: false },
	commands: [StopSession, RefuseSessionPayment],
	keyOf: (command) => command.session,
	decide: {
		StopSession: (state, { stop }) => (state.stop === null ? [new SessionStopped({ stop })] : []),
		RefuseSessionPayment: (state) => (state.refused ? [] : [new SessionPaymentRefused({})]),
	},
	evolve: {
		SessionStopped: (state, { stop }) => ({ ...state, stop }),
		SessionPaymentRefused: (state) => ({ ...state, refused: true }),
	},
}) {}

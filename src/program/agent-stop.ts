// Why an agent session ended with no output. The model of the session tells its Run with the command `AgentStopped`
// before it answers the session in place of a model call; the Run reads the stop from its aggregate, not from the text
// of the answer.
import * as Schema from "effect/Schema";
import { ForgeAccessError } from "../shared/errors.ts";

/** A Spend limit that a Run reached, as `SpendStop` of the Spend module. */
const SpendStopSchema = Schema.Struct({ message: Schema.String, skip: Schema.optional(Schema.Boolean), monthly: Schema.optional(Schema.Boolean) });

/**
 * `spend`: a response reached a Spend limit of the Run. `budget`: the conversation reached the cost budget of its agent.
 * `model-error`: a model call failed. `forge`: the Spend check could not read the Forge (a `ForgeAccessError`).
 */
export const AgentStop = Schema.Union([
	Schema.Struct({ reason: Schema.Literal("spend"), stop: SpendStopSchema }),
	Schema.Struct({ reason: Schema.Literal("budget"), costUsd: Schema.Number }),
	Schema.Struct({ reason: Schema.Literal("model-error"), error: Schema.String }),
	Schema.Struct({ reason: Schema.Literal("forge"), message: Schema.String, detail: Schema.String }),
]);
export type AgentStop = typeof AgentStop.Type;

/**
 * The answer that a session gets in place of a model call when it stops. People read it in the live view of the Run;
 * no code reads it back.
 */
export function stopText(stop: AgentStop): string {
	switch (stop.reason) {
		case "spend":
			return `The agent stopped: ${stop.stop.message}`;
		case "budget":
			return `The agent stopped at its cost budget, after ${stop.costUsd} US dollars.`;
		case "model-error":
			return `The model call failed: ${stop.error}`;
		case "forge":
			return `The agent stopped: the Spend check could not read the Forge: ${stop.message}`;
	}
}

/** The `ForgeAccessError` of a `forge` stop. */
export function forgeErrorOfStop(stop: { readonly message: string; readonly detail: string }): ForgeAccessError {
	const head = stop.message.endsWith(`: ${stop.detail}`) ? stop.message.slice(0, -(stop.detail.length + 2)) : stop.message;
	return new ForgeAccessError(head, stop.detail);
}

// The request IDs that an Instance handled once and must not handle again, such as the webhook delivery of a Steward
// Command that the Steward refused with a tip comment. Its id is the Instance id and `/requests`. A request ID counts for
// `REQUEST_RETENTION_MS`, as the request ID that starts a Run does.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { type InstanceId, objectKey } from "./instance-id.ts";
import { handledBefore, keepRecent } from "./pull-request.ts";

/** The id of the request claims of an Instance. */
export function requestClaimsId(instance: InstanceId): string {
	return objectKey(instance, "requests");
}

export class RequestClaimed extends Domain.Event("RequestClaimed", { requestId: Schema.String, at: Schema.optional(Schema.Number) }) {}

/**
 * Mark a request ID handled at `at` (epoch milliseconds on the Instance clock). `claimed` is true the first time, false
 * when it was handled before.
 */
export class ClaimRequest extends Domain.Command("ClaimRequest", {
	input: { claims: Schema.String, requestId: Schema.String, at: Schema.optional(Schema.Number) },
	events: [RequestClaimed],
	reply: { claimed: Schema.Boolean },
}) {}

export class RequestClaims extends Domain.Aggregate("RequestClaims", {
	id: Schema.String,
	state: Schema.Struct({ handled: Schema.Array(Schema.String), times: Schema.optional(Schema.Record(Schema.String, Schema.Number)) }),
	initial: { handled: [] },
	commands: [ClaimRequest],
	keyOf: (command) => command.claims,
	decide: {
		ClaimRequest: (state, { requestId, at }) =>
			handledBefore(state.handled, state.times, requestId, at) ? [] : [new RequestClaimed({ requestId, ...(at !== undefined && { at }) })],
	},
	evolve: {
		RequestClaimed: (state, { requestId, at }) => {
			const recent = keepRecent(state.handled.filter((id) => id !== requestId), state.times, at);
			return {
				handled: [...recent.handled, requestId],
				...(at === undefined ? (recent.times === undefined ? {} : { times: recent.times }) : { times: { ...recent.times, [requestId]: at } }),
			};
		},
	},
	reply: {
		ClaimRequest: (_state, events) => ({ claimed: events.length > 0 }),
	},
}) {}

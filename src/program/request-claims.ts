// The request IDs that an Instance handled once and must not handle again, such as the webhook delivery of a Steward
// Command that the Steward refused with a tip comment. Its id is the Instance id and `/requests`.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { type InstanceId, objectKey } from "./instance-id.ts";

/** The id of the request claims of an Instance. */
export function requestClaimsId(instance: InstanceId): string {
	return objectKey(instance, "requests");
}

export class RequestClaimed extends Domain.Event("RequestClaimed", { requestId: Schema.String }) {}

/** Mark a request ID handled. `claimed` is true the first time, false when it was handled before. */
export class ClaimRequest extends Domain.Command("ClaimRequest", {
	input: { claims: Schema.String, requestId: Schema.String },
	events: [RequestClaimed],
	reply: { claimed: Schema.Boolean },
}) {}

export class RequestClaims extends Domain.Aggregate("RequestClaims", {
	id: Schema.String,
	state: Schema.Struct({ handled: Schema.Array(Schema.String) }),
	initial: { handled: [] },
	commands: [ClaimRequest],
	keyOf: (command) => command.claims,
	decide: {
		ClaimRequest: (state, { requestId }) => (state.handled.includes(requestId) ? [] : [new RequestClaimed({ requestId })]),
	},
	evolve: {
		RequestClaimed: (state, { requestId }) => ({ handled: [...state.handled, requestId] }),
	},
	reply: {
		ClaimRequest: (_state, events) => ({ claimed: events.length > 0 }),
	},
}) {}

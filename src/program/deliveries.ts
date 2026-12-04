// Where the HTTP API of the Instance program hands each webhook delivery whose signature it checked.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { WebhookResult } from "../forge/webhooks.ts";
import type { InstanceId } from "./instance-id.ts";

/** A webhook delivery that the HTTP API read and checked. */
export type Delivery = Extract<WebhookResult, { readonly ok: true }>["event"];

export class Deliveries extends Context.Service<
	Deliveries,
	{
		/** Keep a delivery for `instance`, to act on it. It fails when the delivery could not be kept, so the Forge can send it again. */
		readonly deliver: (instance: InstanceId, delivery: Delivery) => Effect.Effect<void, DeliveryNotKept>;
	}
>()("open-ship/Deliveries") {}

/** The Instance could not keep a delivery, as when its control plane does not answer. */
export class DeliveryNotKept extends Schema.TaggedError<DeliveryNotKept>()("DeliveryNotKept", { deliveryId: Schema.String }) {}

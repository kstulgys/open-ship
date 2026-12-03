// Where the HTTP API of the Instance program hands each webhook delivery whose signature it checked.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { WebhookResult } from "../forge/webhooks.ts";
import type { InstanceId } from "./instance-id.ts";

/** A webhook delivery that the HTTP API read and checked. */
export type Delivery = Extract<WebhookResult, { readonly ok: true }>["event"];

export class Deliveries extends Context.Service<
	Deliveries,
	{
		/** Act on a delivery for `instance`. */
		readonly deliver: (instance: InstanceId, delivery: Delivery) => Effect.Effect<void>;
	}
>()("open-ship/Deliveries") {}

/** No Agent runs on the Instance program yet, so a checked delivery starts nothing. */
export const ignoreDeliveries: Layer.Layer<Deliveries> = Layer.succeed(Deliveries, { deliver: () => Effect.void });

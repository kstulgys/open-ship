// The control plane that holds the Durable Objects of the Instances: a Rivet engine, or memory in tests. The health
// check of an Instance asks it.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class ControlPlane extends Context.Service<
	ControlPlane,
	{
		/** Whether the control plane answers now. */
		readonly answers: Effect.Effect<boolean>;
	}
>()("open-ship/ControlPlane") {}

/** A Rivet engine at `endpoint`. It answers when `GET /health` gets a 2xx status within 2 seconds. */
export const rivetControlPlane = (endpoint: string): Layer.Layer<ControlPlane> =>
	Layer.succeed(ControlPlane, {
		answers: Effect.promise(() =>
			fetch(new URL("/health", endpoint), { signal: AbortSignal.timeout(2_000) }).then(
				(response) => response.ok,
				() => false,
			),
		),
	});

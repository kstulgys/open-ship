// The saga spike (ticket 19) on Rivet: the spike program on the object host of the class `SagaSpike`, with the session
// conversations in the actor's SQLite. A node of the local pool loads this module (see saga-spike-node.ts), and the
// caller of the test reaches its objects through the gateway of the engine (see saga-spike-caller.ts).
import * as DomainRivet from "@alchemy.run/domain/Rivet";
import * as Rivet from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { RivetStorage } from "../../src/program/rivet-storage.ts";
import { spikeProgram } from "./saga-spike.ts";

/** The pool of the test engine runs already: deploying to it does nothing. */
const RunningPool = Layer.succeed(PoolHost, {
	deployExternal: () => Effect.void,
	deployCrate: () => Effect.void,
	deployDockerfile: () => Effect.void,
} as never);

const SpikeObjects = Rivet.layerObjectHost("SagaSpike", { main: import.meta.url, pool: RunningPool });

export default spikeProgram(DomainRivet.layerDurableObjects().pipe(Layer.provideMerge(SpikeObjects)), RivetStorage);

/** The gateway of the engine for a caller of the `SagaSpike` objects, from RIVET_ENDPOINT, RIVET_TOKEN and RIVET_NAMESPACE. */
export function gatewayRuntime(env: Record<string, string | undefined>): Layer.Layer<RuntimeContext> {
	const bound: Record<string, string | undefined> = {
		RIVET_SagaSpike_ENDPOINT: env.RIVET_ENDPOINT,
		RIVET_SagaSpike_TOKEN: env.RIVET_TOKEN,
		RIVET_SagaSpike_NAMESPACE: env.RIVET_NAMESPACE,
		RIVET_SagaSpike_POOL: env.RIVET_POOL,
	};
	return Layer.succeed(RuntimeContext, {
		Type: "saga-spike-caller",
		id: "caller",
		env: {},
		get: (key: string) => Effect.succeed(bound[key] as never),
		set: (id: string) => Effect.succeed(id),
	} as never);
}

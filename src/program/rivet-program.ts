// The Instance program on Rivet: the pull request aggregate, the Instance aggregate, their policy and the agent sessions
// are Durable Objects of one class, `OpenShip`, and the sessions keep their conversations in `RivetStorage`. A node of the
// pool builds this Layer to host the objects. A caller, such as `import-0.3`, builds it to reach the objects through the
// gateway of the control plane, with the gateway that `gatewayRuntime` binds.
import "./runtime-phase.ts";
import { join } from "node:path";
import * as DomainRivet from "@alchemy.run/domain/Rivet";
import * as Rivet from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createGitHubForge } from "../forge/github.ts";
import { selfHostConfigSource } from "./config-source.ts";
import { ControlPlane } from "./control-plane.ts";
import { ProgramOptions, reviewProgram } from "./review-program.ts";
import { RivetStorage } from "./rivet-storage.ts";

// The control plane and its pool run already: building this Layer deploys nothing.
const Pool = Layer.succeed(PoolHost, {
	deployExternal: () => Effect.void,
	deployCrate: () => Effect.void,
	deployDockerfile: () => Effect.void,
} as never);

/** The self-hosted Instance program on Rivet, with the Instance config at `configPath` and the secrets in `env`. */
export function rivetProgram(options: {
	readonly configPath: string;
	readonly env: Record<string, string | undefined>;
	readonly log: (message: string, error?: unknown) => void;
}) {
	const Objects = Rivet.layerObjectHost("OpenShip", { main: import.meta.url, pool: Pool });
	const Options = Layer.succeed(ProgramOptions, {
		forge: (_instance, config) =>
			createGitHubForge(config.github, { gitDir: join(config.dataDir, "forge-git"), tempDir: join(config.dataDir, "tmp"), log: options.log }),
		log: options.log,
	});
	const Config = selfHostConfigSource({ configPath: options.configPath, env: options.env, log: options.log });
	const Answers = Layer.succeed(ControlPlane, { answers: Effect.succeed(true) });
	return reviewProgram(RivetStorage).pipe(
		Layer.provideMerge(Layer.mergeAll(Config, Options, Answers)),
		Layer.provide(DomainRivet.layerDurableObjects().pipe(Layer.provideMerge(Objects))),
	);
}

/**
 * What a deploy binds into the environment of a caller of the `OpenShip` objects: the gateway of the control plane, from
 * RIVET_ENDPOINT, RIVET_TOKEN, RIVET_NAMESPACE and RIVET_POOL.
 */
export function gatewayRuntime(env: Record<string, string | undefined>): Layer.Layer<RuntimeContext> {
	const bound: Record<string, string | undefined> = {
		RIVET_OpenShip_ENDPOINT: env.RIVET_ENDPOINT,
		RIVET_OpenShip_TOKEN: env.RIVET_TOKEN,
		RIVET_OpenShip_NAMESPACE: env.RIVET_NAMESPACE,
		RIVET_OpenShip_POOL: env.RIVET_POOL,
	};
	return Layer.succeed(RuntimeContext, {
		Type: "open-ship-caller",
		id: "caller",
		env: {},
		get: (key: string) => Effect.succeed(bound[key] as never),
		set: (id: string) => Effect.succeed(id),
	} as never);
}

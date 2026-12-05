// The Instance program on Rivet: the pull request aggregate, the Instance aggregate, their policy and the agent sessions
// are Durable Objects of one class, `OpenShip`, and the sessions keep their conversations in `RivetStorage`. A node of the
// pool loads this module and hosts the objects of its default export. A caller, such as `open-ship serve` or
// `import-0.3`, builds `selfHostedProgram` to reach the objects through the gateway of the control plane, with the
// gateway that `gatewayRuntime` binds. A stack that serves many Instances (Open Ship Cloud) builds `rivetProgram` with
// its own config source, and its nodes load its own module (`objectHost`).
//
// The class deploys to the pool that `ProgramPool` names: the Instance stack gives `InstancePool`. With no
// `ProgramPool`, the control plane and its pool run already, and building the class deploys nothing.
//
// A process that runs this module without a bundle (a node or caller of a test, `open-ship serve`) imports
// ./runtime-phase.ts first. The Instance stack imports this module to deploy, so the module itself must not.
import { join } from "node:path";
import * as DomainRivet from "@alchemy.run/domain/Rivet";
import * as Rivet from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { RuntimeContext, unwrapRedactedMarker } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { createGitHubForge } from "../forge/github.ts";
import type { InstanceConfig } from "../instance-config/instance-config.ts";
import { type InstanceConfigSource, selfHostConfigSource } from "./config-source.ts";
import { ControlPlane } from "./control-plane.ts";
import type { InstanceId } from "./instance-id.ts";
import { ProgramOptions, reviewProgram } from "./review-program.ts";
import { RivetStorage } from "./rivet-storage.ts";

/** The pool that the `OpenShip` class deploys to. The class phase builds it, so the pool registers with the class. */
export class ProgramPool extends Context.Service<ProgramPool, Layer.Layer<PoolHost, never, any>>()("open-ship/ProgramPool") {}

/** A pool that runs already: deploying to it does nothing. */
const RunningPool = Layer.succeed(PoolHost, {
	deployExternal: () => Effect.void,
	deployCrate: () => Effect.void,
	deployDockerfile: () => Effect.void,
} as never);

const Pool: Layer.Layer<PoolHost, never, any> = Layer.unwrap(
	Effect.map(Effect.serviceOption(ProgramPool), (pool) => Option.getOrElse(pool, () => RunningPool)),
);

/**
 * The host of the `OpenShip` objects, for a pool whose nodes load the module `main`: on a node it hosts them, and
 * elsewhere it reaches them through the gateway. That module's default export must be the program.
 */
export const objectHost = (main: string) => Rivet.layerObjectHost("OpenShip", { main, pool: Pool });

/** The host of the `OpenShip` objects of a node that loads this module. */
export const OpenShipObjects = objectHost(import.meta.url);

export interface RivetProgramOptions<E> {
	/** Where each Instance gets its Instance config and its secrets. */
	readonly config: Layer.Layer<InstanceConfigSource, E>;
	readonly log: (message: string, error?: unknown) => void;
	/** The folder of the git mirror and the temporary files of the Forge of an Instance. Default: its data folder. */
	readonly workDir?: (instance: InstanceId, config: InstanceConfig) => string;
	/** Whether the control plane answers, for the health check. The default says yes. */
	readonly controlPlane?: Layer.Layer<ControlPlane>;
	/** The host of the `OpenShip` objects. Default: `OpenShipObjects`, for nodes that load this module. */
	readonly objects?: typeof OpenShipObjects;
	/** How long the platform keeps a command receipt. Default: `RECEIPT_WINDOW`. A test sets a short window. */
	readonly receipts?: Duration.Input;
}

/**
 * How long the platform keeps a command receipt. A webhook delivery is a command whose ID is the delivery ID, so a
 * redelivery within 30 days decides nothing. The platform deletes a receipt past its window when the same object keeps
 * a later receipt.
 */
export const RECEIPT_WINDOW: Duration.Input = "30 days";

/** The Instance program on Rivet, with the Instance configs and secrets of `config`. */
export function rivetProgram<E>(options: RivetProgramOptions<E>) {
	const workDir = options.workDir ?? ((_instance, config) => config.dataDir);
	const Options = Layer.succeed(ProgramOptions, {
		forge: (instance, config) =>
			createGitHubForge(config.github, {
				gitDir: join(workDir(instance, config), "forge-git"),
				tempDir: join(workDir(instance, config), "tmp"),
				log: options.log,
			}),
		log: options.log,
	});
	const Answers = options.controlPlane ?? Layer.succeed(ControlPlane, { answers: Effect.succeed(true) });
	return reviewProgram(RivetStorage).pipe(
		Layer.provideMerge(Layer.mergeAll(options.config, Options, Answers)),
		Layer.provide(DomainRivet.layerDurableObjects({ retention: { receipts: options.receipts ?? RECEIPT_WINDOW } }).pipe(Layer.provideMerge(options.objects ?? OpenShipObjects))),
	);
}

/** The self-hosted Instance program on Rivet, with the Instance config at `configPath` and the secrets in `env`. */
export function selfHostedProgram(options: {
	readonly configPath: string;
	readonly env: Record<string, string | undefined>;
	readonly log: (message: string, error?: unknown) => void;
	readonly controlPlane?: Layer.Layer<ControlPlane>;
	readonly receipts?: Duration.Input;
}) {
	return rivetProgram({
		config: selfHostConfigSource({ configPath: options.configPath, env: options.env, log: options.log }),
		log: options.log,
		...(options.controlPlane && { controlPlane: options.controlPlane }),
		...(options.receipts !== undefined && { receipts: options.receipts }),
	});
}

const log = (message: string, error?: unknown) => console.log(message, ...(error === undefined ? [] : [error]));

/**
 * The environment of a node, with each secret that a deploy sealed as `{"_tag":"Redacted","value":...}` opened to its value.
 */
function nodeEnvironment(env: Record<string, string | undefined>): Record<string, string | undefined> {
	return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value === undefined ? value : unwrapRedactedMarker(value)]));
}

const nodeEnv = nodeEnvironment(process.env);

/**
 * The program that a node of the pool hosts: the Instance config in OPEN_SHIP_CONFIG_YAML, which an Instance stack
 * gives its nodes, or else in the file at OPEN_SHIP_CONFIG (default `open-ship.yml`).
 */
export default selfHostedProgram({ configPath: nodeEnv.OPEN_SHIP_CONFIG ?? "open-ship.yml", env: nodeEnv, log });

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

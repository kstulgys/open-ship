// The Rivet control plane and the pool of nodes of an Instance stack, on the host that OPEN_SHIP_HOST names. Every
// Durable Object of the Instance program takes `InstancePool`, so all of them run on the same nodes.
import * as Rivet from "@alchemy.run/rivet";
import * as RivetCloud from "@alchemy.run/rivet/Cloud";
import * as RivetDocker from "@alchemy.run/rivet/Docker";
import * as RivetFly from "@alchemy.run/rivet/Fly";
import * as RivetHetzner from "@alchemy.run/rivet/Hetzner";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Stack } from "alchemy/Stack";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { DockerPool } from "./docker-pool.ts";
import { ENGINE_IMAGE } from "./engine-image.ts";
import { FlyPool, HetznerPool, RivetCloudPool } from "./node-pools.ts";
import { type HostName, hostName, isProtectedStage, nodeCount, protectedStages } from "./host.ts";

/** The port of the control plane API on the Docker host: OPEN_SHIP_RIVET_PORT, 6420 when it is not set. */
const rivetPort = Config.Int("OPEN_SHIP_RIVET_PORT").pipe(Config.withDefault(6420));
/**
 * The Fly region or the Hetzner location of the Rivet engine and of the nodes: OPEN_SHIP_REGION, the default of the
 * host when it is not set.
 */
const region = Config.String("OPEN_SHIP_REGION").pipe(Config.withDefault(undefined));

const controlPlanes = {
	docker: Effect.map(rivetPort, (port) => RivetDocker.SwarmControlPlane("Rivet", { port, image: ENGINE_IMAGE })),
	fly: Effect.map(region, (region) => RivetFly.MachineControlPlane("Rivet", { image: ENGINE_IMAGE, ...(region === undefined ? {} : { region }) })),
	hetzner: Effect.map(region, (location) => RivetHetzner.ServerControlPlane("Rivet", { image: ENGINE_IMAGE, ...(location === undefined ? {} : { location }) })),
	"rivet-cloud": Effect.succeed(RivetCloud.ControlPlane("Rivet")),
} satisfies Record<HostName, Effect.Effect<Layer.Layer<Rivet.Cluster, any, any>, any, any>>;

/** Whether the stage that deploys is protected (see `isProtectedStage`). False where the program runs. */
export const stageIsProtected: Effect.Effect<boolean> = Effect.gen(function* () {
	if (globalThis.__ALCHEMY_RUNTIME__) return false;
	const stack = yield* Effect.serviceOption(Stack);
	if (Option.isNone(stack)) return false;
	return isProtectedStage(stack.value.stage, yield* protectedStages);
}).pipe(Effect.orDie);

/**
 * The control plane of the stack. On a protected stage, a plan that would replace or delete one of its resources (the
 * engines, their storage, the admin token, the namespace) fails before it changes anything.
 */
export const InstanceControlPlane: Layer.Layer<Rivet.Cluster, never, any> = Layer.unwrap(
	Effect.gen(function* () {
		const controlPlane: Layer.Layer<Rivet.Cluster, any, any> = yield* controlPlanes[yield* hostName];
		if (!(yield* stageIsProtected)) return controlPlane;
		return controlPlane.pipe(Layer.provide(Layer.succeed(RemovalPolicy.RemovalPolicy, "protect")));
	}),
).pipe(Layer.orDie);

/** The pool of nodes on each host. The nodes of Fly and Hetzner go to the region of the Rivet engine. */
const pools = {
	docker: (replicas: number) => Effect.succeed(DockerPool("Nodes", { replicas })),
	fly: (replicas: number) => Effect.map(region, (region) => FlyPool("Nodes", { replicas, ...(region === undefined ? {} : { region }) })),
	hetzner: (replicas: number) => Effect.map(region, (location) => HetznerPool("Nodes", { replicas, ...(location === undefined ? {} : { location }) })),
	"rivet-cloud": (nodeCount: number) => Effect.succeed(RivetCloudPool("Nodes", { nodeCount })),
} satisfies Record<HostName, (nodes: number) => Effect.Effect<Layer.Layer<PoolHost, never, any>, any, any>>;

/** The pool of nodes that runs every Durable Object of the Instance program. OPEN_SHIP_NODES sets its size. */
export const InstancePool: Layer.Layer<PoolHost, never, any> = Layer.unwrap(
	Effect.gen(function* () {
		const pool: Layer.Layer<PoolHost, never, any> = yield* pools[yield* hostName](yield* nodeCount);
		return pool.pipe(Layer.provide(InstanceControlPlane));
	}),
).pipe(Layer.orDie);

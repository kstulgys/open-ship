// A Durable Object that answers a ping. The health check of the Instance calls it, through the gateway of the control
// plane, to prove that the control plane answers and that a node of the pool runs the Instance program.
import * as Rivet from "@alchemy.run/rivet";
import * as Effect from "effect/Effect";
import { InstancePool } from "./instance-pool.ts";

export default class PoolHealth extends Rivet.DurableObject<PoolHealth>()(
	"PoolHealth",
	{ main: import.meta.url },
	Effect.gen(function* () {
		return Effect.gen(function* () {
			return { ping: () => Effect.succeed("pong" as const) };
		});
	}).pipe(Effect.provide(InstancePool)),
) {}

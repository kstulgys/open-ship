// The adapter of the Forge External System on the Instance program: each op calls the `Forge` object of its Instance,
// as the Instance runtime built it (`createGitHubForge` on a real Instance, the fake Forge in the test harness).
import * as Effect from "effect/Effect";
import { Forge, forgeAdapter } from "../forge/forge.external.ts";
import type { InstanceId } from "./instance-id.ts";
import { InstanceRuntimes } from "./review-program.ts";

export const GitHubForgeLive = Forge.toLayer(
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		return forgeAdapter((instance) => Effect.map(runtimes.of(instance as InstanceId), (runtime) => runtime.forge));
	}),
);

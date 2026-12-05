// The Forge External System on the fake Forge, for tests and stories that run a policy or a saga with no GitHub.
import * as Effect from "effect/Effect";
import { Forge, forgeAdapter } from "../../src/forge/forge.external.ts";
import type { Forge as ForgeApi } from "../../src/forge/forge.ts";

/** The Forge External System over `forge` for every Instance. */
export const forgeStub = (forge: ForgeApi) => Forge.toLayer(Effect.succeed(forgeAdapter(() => Effect.succeed(forge))));

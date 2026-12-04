import type * as Effect from "effect/Effect";
import type * as PoolHost from "../../node_modules/@alchemy.run/rivet/lib/internal/PoolHost.js";

export { isImageProgram, makePoolLayer } from "../../node_modules/@alchemy.run/rivet/lib/internal/PoolHost.js";
export declare const alchemyPoolHost: Effect.Effect<typeof PoolHost>;

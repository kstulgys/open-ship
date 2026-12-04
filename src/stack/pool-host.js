// The helpers that Alchemy builds its pools of nodes with (makePoolLayer, bundleNodes and the node environment). Alchemy
// does not export them, so this file loads them by path from the installed @alchemy.run/rivet, and pool-host.d.ts gives
// their types from the built package: the type check then leaves the Alchemy source out. Check both files again when
// Alchemy changes.
//
// The path comes from the package that Node resolution finds, so it also works where open-ship is a dependency (Open
// Ship Cloud). The helpers load only at deploy: on a node, a pool is only a name, and the node has no Alchemy source.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PoolHost } from "@alchemy.run/rivet/Host";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

let loaded;

/** Alchemy's internal PoolHost module, loaded once, at deploy. */
export const alchemyPoolHost = Effect.promise(() => {
	loaded ??= import(
		pathToFileURL(join(dirname(createRequire(import.meta.url).resolve("@alchemy.run/rivet/package.json")), "src", "internal", "PoolHost.ts")).href
	);
	return loaded;
});

/** Whether a node program is an image of its own (a Rust crate or a Dockerfile), not a JavaScript bundle. */
export const isImageProgram = (program) => !("main" in program);

/** A pool that deploys nothing: where the program runs, the pool is only a name. */
const RUNNING_POOL = Layer.succeed(PoolHost, {
	deployExternal: () => Effect.void,
	deployCrate: () => Effect.void,
	deployDockerfile: () => Effect.void,
});

/** Alchemy's makePoolLayer: a pool whose `nodes` declares the service that runs its nodes. */
export const makePoolLayer = (options) =>
	Layer.unwrap(
		Effect.suspend(() =>
			globalThis.__ALCHEMY_RUNTIME__ ? Effect.succeed(RUNNING_POOL) : Effect.map(alchemyPoolHost, (internal) => internal.makePoolLayer(options)),
		),
	);

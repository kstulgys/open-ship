// The HTTP server of the Review on the Instance program, beside the local Rivet pool: it takes webhooks and reaches
// the objects through the gateway of the engine. It prints `listening <url>` when it serves.
import "./rivet-runtime.ts";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { serveProgram } from "../../src/program/serve.ts";
import program from "./rivet-program.ts";

// What a deploy binds into the environment of a caller: the gateway of the engine.
const bound: Record<string, string | undefined> = {
	RIVET_OpenShip_ENDPOINT: process.env.RIVET_ENDPOINT,
	RIVET_OpenShip_TOKEN: process.env.RIVET_TOKEN,
	RIVET_OpenShip_NAMESPACE: process.env.RIVET_NAMESPACE,
	RIVET_OpenShip_POOL: process.env.RIVET_POOL,
};
const Runtime = Layer.succeed(RuntimeContext, {
	Type: "open-ship-test-server",
	id: "server",
	env: {},
	get: (key: string) => Effect.succeed(bound[key] as never),
	set: (id: string) => Effect.succeed(id),
} as never);

const server = await serveProgram({ program: program.pipe(Layer.provide(Runtime)) as never, host: "127.0.0.1", port: 0 });
console.log(`listening ${server.url}`);

// The caller of the saga spike (ticket 19): it reaches the `SagaSpike` objects on the local Rivet pool through the gateway
// of the engine, and serves the test on HTTP. POST /start {key, wait} starts a run, GET /status?key= reads it, POST /go
// {key, value} signals `Go`, and GET /job?key= reads the `SpikeJob` aggregate.
import "../../src/program/runtime-phase.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Go, SpikeJob, SpikeRun } from "./saga-spike.ts";
import program, { gatewayRuntime } from "./saga-spike-rivet.ts";

// The class phase asks for deploy providers in its type; a caller in the runtime phase deploys nothing.
const runtime = ManagedRuntime.make(program.pipe(Layer.provide(gatewayRuntime(process.env))) as Layer.Layer<any>);

const routes: Record<string, (url: URL, body: Record<string, unknown>) => Effect.Effect<unknown, unknown, any>> = {
	"POST /start": (_url, { key, wait }) =>
		Effect.gen(function* () {
			yield* (yield* SpikeRun).start(String(key), { wait: Boolean(wait) });
			return {};
		}),
	"GET /status": (url) => Effect.gen(function* () {
		return yield* (yield* SpikeRun).get(url.searchParams.get("key")!).status;
	}),
	"POST /go": (_url, { key, value }) =>
		Effect.gen(function* () {
			yield* (yield* SpikeRun).get(String(key)).signal(Go, String(value));
			return {};
		}),
	"GET /job": (url) => Effect.gen(function* () {
		return yield* (yield* SpikeJob).get(url.searchParams.get("key")!);
	}),
};

const server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch: async (request) => {
		const url = new URL(request.url);
		const route = routes[`${request.method} ${url.pathname}`];
		if (route === undefined) return new Response("not found", { status: 404 });
		const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
		try {
			return Response.json(await runtime.runPromise(route(url, body) as Effect.Effect<unknown, unknown, never>));
		} catch (error) {
			return new Response(String(error), { status: 500 });
		}
	},
});
console.log(`spike caller listening on http://127.0.0.1:${server.port}`);

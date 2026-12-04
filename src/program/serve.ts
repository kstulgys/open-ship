// Serve the HTTP API of the Instance program in this process, as the Alchemy Server runtime of an Instance stack or a
// test does.
import { BunHttpServer } from "@effect/platform-bun";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { InstanceConfigSource } from "./config-source.ts";
import type { ControlPlane } from "./control-plane.ts";
import type { Deliveries } from "./deliveries.ts";
import { httpApp } from "./routes.ts";
import { Dashboards } from "./dashboards.ts";

/** The services that the HTTP API needs. */
export type ProgramServices = InstanceConfigSource | ControlPlane | Deliveries;

export interface ProgramServer {
	/** Base URL of the HTTP server. */
	readonly url: string;
	/** Run an effect with the services of the program, such as a move of its test clock. */
	run<A>(effect: Effect.Effect<A, never, any>): Promise<A>;
	/** Stop serving, then close each service of the program. */
	close(): Promise<void>;
}

/**
 * Build `program`, then serve the HTTP API on `host` and `port` (0: a free port). Rejects with the error that the build
 * of `program` failed with, such as an `InstanceConfigError`.
 */
export async function serveProgram(options: {
	readonly program: Layer.Layer<ProgramServices, unknown>;
	readonly host: string;
	readonly port: number;
}): Promise<ProgramServer> {
	const scope = Effect.runSync(Scope.make());
	const started = await Effect.runPromiseExit(
		Effect.gen(function* () {
			const program = yield* Layer.buildWithScope(options.program, scope);
			const server = yield* Layer.buildWithScope(BunHttpServer.layer({ port: options.port, hostname: options.host }), scope);
			const http = Context.get(server, HttpServer.HttpServer);
			yield* http.serve(httpApp.pipe(Effect.provideContext(program))).pipe(Effect.provideService(Scope.Scope, scope));
			// Added last, so it runs first at a stop: the live views close before the server stops, which waits for them.
			const dashboards = Context.getOption(program as unknown as Context.Context<Dashboards>, Dashboards);
			if (dashboards._tag === "Some") yield* Scope.addFinalizer(scope, dashboards.value.close);
			const url = HttpServer.formatAddress(http.address);
			yield* Context.get(program, InstanceConfigSource).started(url);
			return { url, program };
		}),
	);
	if (Exit.isFailure(started)) {
		await Effect.runPromise(Scope.close(scope, Exit.void));
		throw Cause.squash(started.cause);
	}
	const { url, program } = started.value;
	return {
		url,
		run: <A>(effect: Effect.Effect<A, never, any>) => Effect.runPromise(Effect.provideContext(effect, program as Context.Context<any>) as Effect.Effect<A>),
		close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
	};
}

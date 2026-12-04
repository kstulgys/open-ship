// The HTTP server of an Instance stack: the webhook route, the health check, the setup page and the dashboard of the
// Instance program. The Deliveries and Runs of the program run on the nodes of the pool, as the `OpenShip` objects. Each host runs it in its own server runtime (docker-server.ts, fly-server.ts, hetzner-server.ts).
import { readFile } from "node:fs/promises";
import * as Output from "alchemy/Output";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { InstanceConfigSource } from "../program/config-source.ts";
import { ControlPlane } from "../program/control-plane.ts";
import { OpenShipObjects, ProgramPool, selfHostedProgram } from "../program/rivet-program.ts";
import { httpApp } from "../program/routes.ts";
import { InstancePool } from "./instance-pool.ts";
import { secretNames } from "./host.ts";
import PoolHealth from "./pool-health.ts";

/** Where the server keeps the Setup token of a new Instance. The setup page keeps the GitHub App in the Instance aggregate. */
export const DATA_DIR = "/data";
/** The port that the server listens on in its container or Machine. */
export const SERVER_PORT = 3000;

/** The Instance config file that a deploy reads: OPEN_SHIP_CONFIG, `open-ship.yml` when it is not set. */
const configPath = Config.String("OPEN_SHIP_CONFIG").pipe(Config.withDefault("open-ship.yml"));

/**
 * The environment of the server and the nodes, read when the stack deploys: the Instance config as
 * OPEN_SHIP_CONFIG_YAML, and each secret that the config names and the deploy environment has (the shell, .env, or
 * `op run` for 1Password). Each secret stays `Redacted`, so the stack state keeps it encrypted.
 */
export const instanceEnvironment = Effect.gen(function* () {
	// The server runtime evaluates its props too: there, the environment is already in place.
	if (globalThis.__ALCHEMY_RUNTIME__) return {};
	const path = yield* configPath;
	const yaml = yield* Effect.tryPromise({
		try: () => readFile(path, "utf8"),
		catch: (cause) => new Error(`The Instance stack reads the Instance config from ${path} (OPEN_SHIP_CONFIG): ${String(cause)}`),
	});
	const environment: Record<string, string | Redacted.Redacted<string>> = { OPEN_SHIP_CONFIG_YAML: yaml, OPEN_SHIP_CONFIG: `${DATA_DIR}/open-ship.yml` };
	for (const name of secretNames(yaml)) {
		const value = yield* Config.Redacted(name).pipe(Config.option);
		if (value._tag === "Some") environment[name] = value.value;
	}
	return environment;
}).pipe(Effect.orDie);

/**
 * The pool of the `OpenShip` objects: `InstancePool`, and the Instance environment in the environment of its nodes.
 * The class phase of `OpenShip` builds it, so each value set here goes to the nodes with the class.
 */
export const StackProgramPool = Layer.succeed(
	ProgramPool,
	Layer.merge(
		InstancePool,
		Layer.effectDiscard(
			Effect.gen(function* () {
				const context = yield* Effect.serviceOption(RuntimeContext);
				if (context._tag === "None") return;
				const environment = yield* instanceEnvironment;
				for (const [name, value] of Object.entries(environment)) yield* context.value.set(name, Output.literal(value));
			}),
		),
	),
);

/** Whether the gateway answers and a node of the pool runs PoolHealth, within 5 seconds. */
const poolControlPlane = (ping: Effect.Effect<unknown, unknown>) =>
	Layer.succeed(ControlPlane, {
		answers: ping.pipe(
			Effect.timeout("5 seconds"),
			Effect.as(true),
			Effect.catchCause(() => Effect.succeed(false)),
		),
	});

/** The server program: what each host's server runtime runs. */
export const serverProgram = Effect.gen(function* () {
	const pool = yield* PoolHealth;
	// A deploy runs this Effect to bind PoolHealth and to deploy the `OpenShip` objects to the pool: the Instance config
	// and secrets are read where the server runs.
	if (!globalThis.__ALCHEMY_RUNTIME__) {
		yield* Layer.build(OpenShipObjects.pipe(Layer.provide(StackProgramPool)));
		return { fetch: Effect.die(new Error("The Instance server serves only where it runs")) };
	}
	const program = selfHostedProgram({
		configPath: process.env.OPEN_SHIP_CONFIG ?? `${DATA_DIR}/open-ship.yml`,
		env: process.env,
		log: console.log,
		controlPlane: poolControlPlane(pool.getByName("health").ping()),
	}).pipe(Layer.provide(StackProgramPool));
	const context = yield* Layer.build(program).pipe(Effect.orDie);
	// While the Instance waits for a GitHub App, the log of the server gives the setup URL with the Setup token.
	yield* Context.get(context, InstanceConfigSource).started(`http://0.0.0.0:${SERVER_PORT}`);
	return { fetch: httpApp.pipe(Effect.provideContext(context), Effect.orDie) };
});

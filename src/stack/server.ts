// The HTTP server of an Instance stack: the webhook route, the health check, the setup page and the dashboard of the
// Instance program. Each host runs it in its own server runtime (docker-server.ts, fly-server.ts, hetzner-server.ts).
import { readFile } from "node:fs/promises";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { selfHostConfigSource } from "../program/config-source.ts";
import { ControlPlane } from "../program/control-plane.ts";
import { ignoreDeliveries } from "../program/deliveries.ts";
import { httpApp } from "../program/routes.ts";
import { secretNames } from "./host.ts";
import PoolHealth from "./pool-health.ts";

/** Where the server keeps the Setup token and the GitHub App keys of a new Instance. */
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
	// A deploy runs this Effect only to bind PoolHealth: the Instance config and secrets are read where the server runs.
	if (!globalThis.__ALCHEMY_RUNTIME__) return { fetch: Effect.die(new Error("The Instance server serves only where it runs")) };
	const program = Layer.mergeAll(
		selfHostConfigSource({ configPath: process.env.OPEN_SHIP_CONFIG ?? `${DATA_DIR}/open-ship.yml`, env: process.env, log: console.log }),
		poolControlPlane(pool.getByName("health").ping()),
		ignoreDeliveries,
	);
	const context = yield* Layer.build(program).pipe(Effect.orDie);
	return { fetch: httpApp.pipe(Effect.provideContext(context), Effect.orDie) };
});

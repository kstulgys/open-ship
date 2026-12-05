// The Instance that each host runs: its image, its environment and its data folder.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Stack } from "alchemy/Stack";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import { stageInProtectedList, protectedStages, secretNames, serverPort } from "./host.ts";

/** The root of the repository: the build context of the image. */
export const REPO = resolve(import.meta.dirname, "..");

/** The data folder in the container. The image keeps all its state there. */
export const DATA_DIR = "/data";

/** The Instance config file that a deploy reads: OPEN_SHIP_CONFIG, `open-ship.yml` when it is not set. */
const configPath = Config.String("OPEN_SHIP_CONFIG").pipe(Config.withDefault("open-ship.yml"));

/** What the server of each host runs. */
export interface Instance {
	/**
	 * The environment of the process: the Instance config as OPEN_SHIP_CONFIG_YAML, and each secret that the config
	 * names and the deploy environment has (the shell, .env, or `op run` for 1Password). Each secret stays `Redacted`,
	 * so the stack state keeps it encrypted.
	 */
	readonly environment: Record<string, string | Redacted.Redacted<string>>;
	/** The port that the process listens on in its container (`server.port` of the Instance config). */
	readonly port: number;
}

export const instance: Effect.Effect<Instance> = Effect.gen(function* () {
	const path = yield* configPath;
	const yaml = yield* Effect.tryPromise({
		try: () => readFile(path, "utf8"),
		catch: (cause) => new Error(`The Instance stack reads the Instance config from ${path} (OPEN_SHIP_CONFIG): ${String(cause)}`),
	});
	const environment: Record<string, string | Redacted.Redacted<string>> = {
		OPEN_SHIP_CONFIG_YAML: yaml,
		OPEN_SHIP_CONFIG: `${DATA_DIR}/open-ship.yml`,
	};
	for (const name of secretNames(yaml)) {
		const value = yield* Config.Redacted(name).pipe(Config.option);
		if (Option.isSome(value)) environment[name] = value.value;
	}
	return { environment, port: serverPort(yaml) };
}).pipe(Effect.orDie);

/** The secrets of an Instance environment, by name. */
export function secretsOf(environment: Instance["environment"]): Record<string, Redacted.Redacted<string>> {
	return Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, Redacted.Redacted<string>] => typeof entry[1] !== "string"));
}

/** The plain values of an Instance environment, by name. */
export function plainOf(environment: Instance["environment"]): Record<string, string> {
	return Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/**
 * The image that the fly and hetzner hosts run: OPEN_SHIP_IMAGE, or the release image of the version in package.json
 * when it is not set. `scripts/release.sh` pushes that image.
 */
export const releaseImage: Effect.Effect<string> = Effect.gen(function* () {
	const pkg = JSON.parse(yield* Effect.promise(() => readFile(resolve(REPO, "package.json"), "utf8"))) as { version: string };
	return yield* Config.String("OPEN_SHIP_IMAGE").pipe(Config.withDefault(`ghcr.io/kstulgys/open-ship:${pkg.version}`));
}).pipe(Effect.orDie);

/**
 * Whether the stage of this deploy, plan or destroy is in OPEN_SHIP_PROTECTED_STAGES (see `stageInProtectedList`).
 * Each host protects only the resources that hold the data folder. Alchemy refuses the whole plan before it applies
 * any change when the plan would delete or replace a protected resource. So a destroy of a protected stage removes
 * nothing: not the container, the Machine or the server either. A deploy can still replace the container or the server
 * on a protected stage, such as for a new image.
 */
export const currentStageIsProtected: Effect.Effect<boolean> = Effect.gen(function* () {
	const stack = yield* Effect.serviceOption(Stack);
	if (Option.isNone(stack)) return false;
	return stageInProtectedList(stack.value.stage, yield* protectedStages);
}).pipe(Effect.orDie);

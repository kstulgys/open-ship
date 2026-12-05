// What the Instance stack reads from the deploy environment: the host, the protected stages, and the names of the
// variables that hold secrets of the Instance config. The Operator sets them in the environment or in .env.
import * as Config from "effect/Config";
import { parse } from "yaml";
import { DEFAULT_SIGN_IN_KEY_ENV } from "../src/instance-config/instance-config.ts";

/** The hosts that an Instance stack runs on. */
export const HOSTS = ["docker", "fly", "hetzner"] as const;
export type HostName = (typeof HOSTS)[number];

/** The host of the stack: OPEN_SHIP_HOST, `docker` when it is not set. */
export const hostName: Config.Config<HostName> = Config.Literals(HOSTS, "OPEN_SHIP_HOST").pipe(Config.withDefault("docker" as const));

/** OPEN_SHIP_PROTECTED_STAGES, or undefined when it is not set. */
export const protectedStages: Config.Config<string | undefined> = Config.String("OPEN_SHIP_PROTECTED_STAGES").pipe(
	Config.withDefault(undefined),
);

/** The stages that are protected when OPEN_SHIP_PROTECTED_STAGES is not set. */
export const DEFAULT_PROTECTED_STAGES = ["prod", "production"];

/**
 * Whether a deploy, plan or destroy of `stage` must refuse to replace or delete the volume of the data folder.
 * `protectedStages` is OPEN_SHIP_PROTECTED_STAGES, a comma-separated list of stage names.
 */
export function isProtectedStage(stage: string, protectedStages: string | undefined): boolean {
	const names = protectedStages === undefined ? DEFAULT_PROTECTED_STAGES : protectedStages.split(",").map((name) => name.trim());
	return names.includes(stage);
}

/** Variables that the Instance reads when the Instance config names none: the defaults of the Sandbox backends' tokens. */
const DEFAULT_SECRET_NAMES = ["E2B_API_KEY", "SPRITES_TOKEN", "REMOTE_SANDBOX_TOKEN"];

/**
 * The environment variables that an Instance config names as holders of secrets: the value of each `env` key and of
 * each key that ends in `_env`, the items of each `repo_secrets` and `secrets` list, and the defaults of the Sandbox
 * backends. With no `sign_in_key_env`, also the default variable of the sign-in key, which opens the GitHub App of the
 * setup page and the Subscription sign-ins. The stack copies each one that the deploy environment has to the server.
 */
export function secretNames(configYaml: string): string[] {
	const names = new Set<string>(DEFAULT_SECRET_NAMES);
	const top = asRecord(parse(configYaml));
	if (top.sign_in_key_env === undefined) names.add(DEFAULT_SIGN_IN_KEY_ENV);
	const visit = (value: unknown): void => {
		if (Array.isArray(value)) return value.forEach(visit);
		if (value === null || typeof value !== "object") return;
		for (const [key, item] of Object.entries(value)) {
			if ((key === "env" || key.endsWith("_env")) && typeof item === "string") names.add(item);
			else if ((key === "repo_secrets" || key === "secrets") && Array.isArray(item)) {
				for (const name of item) if (typeof name === "string") names.add(name);
			} else visit(item);
		}
	};
	visit(top);
	return [...names].sort();
}

/** The port that the Instance listens on in its container: `server.port` of the Instance config, 3000 when it is not set. */
export function serverPort(configYaml: string): number {
	const port = asRecord(asRecord(parse(configYaml)).server).port;
	return typeof port === "number" ? port : 3000;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

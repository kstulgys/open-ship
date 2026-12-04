// Where an Instance stack runs: its Rivet control plane, its pool of nodes and its HTTP server. The Operator picks the
// host with OPEN_SHIP_HOST, in the environment or in .env, and the stage with `bun alchemy deploy --stage <stage>`.
import * as Config from "effect/Config";
import { parse } from "yaml";
import { DEFAULT_SIGN_IN_KEY_ENV } from "../instance-config/instance-config.ts";

/**
 * The hosts that an Instance stack runs on. `rivet-cloud` runs the control plane and the nodes on Rivet Cloud, and the
 * HTTP server on Fly. docs/hosting/kubernetes.md gives the edits for Kubernetes, AWS and GCP, which this repo does not test.
 */
export const HOSTS = ["docker", "fly", "hetzner", "rivet-cloud"] as const;
export type HostName = (typeof HOSTS)[number];

/** The host of the stack: OPEN_SHIP_HOST, `docker` when it is not set. */
export const hostName: Config.Config<HostName> = Config.Literals(HOSTS, "OPEN_SHIP_HOST").pipe(Config.withDefault("docker" as const));

/** The number of nodes in the pool: OPEN_SHIP_NODES, 1 when it is not set. */
export const nodeCount: Config.Config<number> = Config.Int("OPEN_SHIP_NODES").pipe(Config.withDefault(1));

/** OPEN_SHIP_PROTECTED_STAGES, or undefined when it is not set. */
export const protectedStages: Config.Config<string | undefined> = Config.String("OPEN_SHIP_PROTECTED_STAGES").pipe(
	Config.withDefault(undefined),
);

/** The stages that are protected when OPEN_SHIP_PROTECTED_STAGES is not set. */
export const DEFAULT_PROTECTED_STAGES = ["prod", "production"];

/**
 * Whether a deploy, plan or destroy of `stage` must refuse to replace or delete the control plane or its storage.
 * `protectedStages` is OPEN_SHIP_PROTECTED_STAGES, a comma-separated list of stage names.
 */
export function isProtectedStage(stage: string, protectedStages: string | undefined): boolean {
	const names = protectedStages === undefined ? DEFAULT_PROTECTED_STAGES : protectedStages.split(",").map((name) => name.trim());
	return names.includes(stage);
}

/**
 * Variables that the Instance reads when the Instance config names none: the defaults of the Sandbox backends' tokens.
 */
const DEFAULT_SECRET_NAMES = ["E2B_API_KEY", "SPRITES_TOKEN", "REMOTE_SANDBOX_TOKEN"];

/**
 * The environment variables that an Instance config names as holders of secrets: the value of each `env` key and of
 * each key that ends in `_env`, the items of each `repo_secrets` and `secrets` list, and the defaults of the Sandbox
 * backends. With no `sign_in_key_env`, also the default variable of the sign-in key, which opens the GitHub App of the
 * setup page and the Subscription sign-ins. The stack copies each one that the deploy environment has to the HTTP server
 * and the nodes.
 */
export function secretNames(configYaml: string): string[] {
	const names = new Set<string>(DEFAULT_SECRET_NAMES);
	const parsed: unknown = parse(configYaml);
	const top = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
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
	visit(parsed);
	return [...names].sort();
}

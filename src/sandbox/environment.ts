// The Sandbox environment of a Steward round. The round chooses it once, when it creates its Sandbox, as a descriptor
// that holds no secret value, and keeps the descriptor in its durable state. Each later step of the round, and the
// round after a restart, resolves the descriptor with the Sandbox settings of the Instance config of now. So a change
// to `steward.sandbox` on the base branch reaches only the next round (ADR 0009), and the durable state holds no
// Sandbox secret (ADR 0005).
import { createHash } from "node:crypto";
import type { SandboxEnvironment, SandboxNetwork, SandboxSettings } from "../instance-config/instance-config.ts";
import type { LoadedRepoConfig, RepoSandbox, SandboxSize } from "../repo-config/repo-config.ts";

/**
 * The start of the name of a Sandbox environment that a Repo config defines (`steward.sandbox`). The name of an
 * environment in the Instance config cannot have a dot, so the two never clash.
 */
export const REPO_ENVIRONMENT_PREFIX = "repo.";

/**
 * The Sandbox environment of a round, with no secret value: the name of an environment of the Instance config, or the
 * environment that a Repo config defines, with the names of its Sandbox secrets.
 */
export type EnvironmentDescriptor =
	| { kind: "instance"; name: string }
	| { kind: "repo"; name: string; setup?: string; network: SandboxNetwork; secrets: string[] };

/**
 * What a round chooses: the descriptor of its Sandbox environment, or the name that the Repo config selects and the
 * Instance config lacks. `size`: the Sandbox size that the Repo config asks for, when it asks for one.
 */
export type EnvironmentChoice = { descriptor: EnvironmentDescriptor; size?: SandboxSize } | { unknown: string; size?: SandboxSize };

type Settings = Pick<SandboxSettings, "environments" | "defaultEnvironment" | "repoEnvironments" | "repoSecrets">;

/**
 * Choose the Sandbox environment of a round from the Repo config on the base branch (`loaded`). The Repo config
 * defines one (`steward.sandbox`), selects one by name (`steward.environment`), or selects none, and then the round
 * gets the default environment. A Repo config that is missing or invalid selects none. The caller reads the Repo config
 * of the base branch, never the one of the head branch, so a pull request cannot change the setup of its own rounds.
 */
export function chooseEnvironment(settings: Settings, loaded: LoadedRepoConfig, repo: string, baseRef: string): EnvironmentChoice {
	const steward = loaded.kind === "ok" ? loaded.config.steward : undefined;
	const sized = steward?.sandboxSize !== undefined ? { size: steward.sandboxSize } : {};
	if (steward?.sandbox !== undefined) return { descriptor: repoDescriptor(repo, baseRef, steward.sandbox), ...sized };
	const name = steward?.environment || settings.defaultEnvironment;
	if (!settings.environments.has(name)) return { unknown: name, ...sized };
	return { descriptor: { kind: "instance", name }, ...sized };
}

/**
 * The Sandbox environment of a descriptor, with the values of now. A Repo-defined environment gets the image and the
 * template of the default environment, and the values of its secrets from `sandbox.repo_secrets`. Throws a clear error
 * when the Instance config no longer has the environment, or no longer allows a Sandbox secret.
 */
export function resolveEnvironment(settings: Settings, descriptor: EnvironmentDescriptor): SandboxEnvironment {
	if (descriptor.kind === "instance") {
		const environment = settings.environments.get(descriptor.name);
		if (!environment) {
			throw new Error(`The Instance config no longer has the Sandbox environment \`${descriptor.name}\` of this round`);
		}
		return environment;
	}
	if (!settings.repoEnvironments) {
		throw new Error("The Instance config no longer lets a Repo config define its Sandbox environment (sandbox.repo_environments)");
	}
	const base = mustEnvironment(settings, settings.defaultEnvironment);
	const env: Record<string, string> = {};
	for (const name of descriptor.secrets) {
		const value = settings.repoSecrets[name];
		if (value === undefined) {
			throw new Error(`The Instance config no longer allows the Sandbox secret \`${name}\` of this round (sandbox.repo_secrets)`);
		}
		env[name] = value;
	}
	return { name: descriptor.name, image: base.image, template: base.template, setup: descriptor.setup, env, network: descriptor.network };
}

/** The descriptor in a durable value, such as the workspace document of a subagent; `undefined` when it holds none. */
export function descriptorOf(value: unknown): EnvironmentDescriptor | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const d = value as Record<string, unknown>;
	if (typeof d.name !== "string") return undefined;
	if (d.kind === "instance") return { kind: "instance", name: d.name };
	if (d.kind !== "repo" || (d.network !== "on" && d.network !== "off")) return undefined;
	if (!Array.isArray(d.secrets) || !d.secrets.every((s) => typeof s === "string")) return undefined;
	if (d.setup !== undefined && typeof d.setup !== "string") return undefined;
	return { kind: "repo", name: d.name, ...(d.setup !== undefined && { setup: d.setup }), network: d.network, secrets: [...d.secrets] };
}

/**
 * The descriptor of the Sandbox environment that `steward.sandbox` of the Repo config on `baseRef` defines. Each round
 * of the same Repo and base branch gets the same name.
 */
function repoDescriptor(repo: string, baseRef: string, sandbox: RepoSandbox): EnvironmentDescriptor {
	const hash = createHash("sha256").update(`${repo}@${baseRef}`).digest("hex").slice(0, 16);
	return {
		kind: "repo",
		name: `${REPO_ENVIRONMENT_PREFIX}${hash}`,
		...(sandbox.setup !== undefined && { setup: sandbox.setup }),
		network: sandbox.network,
		secrets: [...sandbox.secrets],
	};
}

/** The Sandbox environment that `steward.sandbox` of the Repo config on `baseRef` defines, with the values of now. */
export function repoEnvironment(settings: Settings, repo: string, baseRef: string, sandbox: RepoSandbox): SandboxEnvironment {
	return resolveEnvironment(settings, repoDescriptor(repo, baseRef, sandbox));
}

/**
 * The environment that `name` names. A Sandbox from before environments existed has no name: it gets the default.
 * `undefined` for a Repo environment that this process did not define after a restart. A backend uses it only when
 * `open` gets no environment.
 */
export function environmentOf(
	settings: Pick<SandboxSettings, "environments" | "defaultEnvironment">,
	name: string | undefined,
): SandboxEnvironment | undefined {
	return settings.environments.get(name || settings.defaultEnvironment);
}

export function mustEnvironment(settings: Pick<SandboxSettings, "environments" | "defaultEnvironment">, name: string): SandboxEnvironment {
	const environment = environmentOf(settings, name);
	if (!environment) throw new Error(`No Sandbox environment named ${name}`);
	return environment;
}

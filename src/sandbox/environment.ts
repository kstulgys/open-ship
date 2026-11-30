// The Sandbox environment of a Steward round. The round chooses the environment once, when it creates its Sandbox.
// It keeps a descriptor of the environment in its durable state, and the descriptor holds no secret value. Each later
// step of the round resolves the descriptor with the Sandbox settings of the Instance config of now. The round does
// this also after a restart. Thus a change to `steward.sandbox` on the base branch reaches only the next round
// (ADR 0009). The durable state holds no Sandbox secret (ADR 0005).
import { createHash } from "node:crypto";
import type { SandboxEnvironment, SandboxNetwork, SandboxSettings } from "../instance-config/instance-config.ts";
import type { LoadedRepoConfig, RepoSandbox, SandboxSize } from "../repo-config/repo-config.ts";

/**
 * The start of the name of a Sandbox environment that a Repo config defines (`steward.sandbox`). The name of an
 * environment in the Instance config cannot have a dot, so the two never clash.
 */
export const REPO_ENVIRONMENT_PREFIX = "repo.";

/**
 * The Sandbox environment of a round, with no secret value. `config`: the name of a Sandbox environment of the Instance
 * config. `repo`: the Sandbox environment that a Repo config defines, with the names of its Sandbox secrets.
 */
export type EnvironmentDescriptor =
	| { kind: "config"; name: string }
	| { kind: "repo"; name: string; setup?: string; network: SandboxNetwork; secrets: string[] };

/**
 * The Sandbox environment that a round chose: its descriptor, and the Sandbox size that the Repo config asks for, when it
 * asks for one.
 */
export type EnvironmentChoice = { descriptor: EnvironmentDescriptor; size?: SandboxSize };

type Settings = Pick<SandboxSettings, "environments" | "defaultEnvironment" | "repoEnvironments" | "repoSecrets">;

/**
 * Choose the Sandbox environment of a round from the Repo config on the base branch (`loaded`). The Repo config
 * defines one (`steward.sandbox`), selects one by name (`steward.environment`), or selects none, and then the round
 * gets the default environment. A Repo config that is missing or invalid selects none. The caller reads the Repo config
 * of the base branch, never the one of the head branch, so a pull request cannot change the setup of its own rounds.
 * `unknown`: the name that the Repo config selects and the Instance config lacks. Then the choice is the default
 * environment.
 */
export function chooseEnvironment(
	settings: Settings,
	loaded: LoadedRepoConfig,
	repo: string,
	baseRef: string,
): EnvironmentChoice & { unknown?: string } {
	const steward = loaded.kind === "ok" ? loaded.config.steward : undefined;
	const sized = steward?.sandboxSize !== undefined ? { size: steward.sandboxSize } : {};
	if (steward?.sandbox !== undefined) return { descriptor: repoDescriptor(repo, baseRef, steward.sandbox), ...sized };
	const name = steward?.environment || settings.defaultEnvironment;
	if (!settings.environments.has(name)) {
		return { descriptor: { kind: "config", name: settings.defaultEnvironment }, unknown: name, ...sized };
	}
	return { descriptor: { kind: "config", name }, ...sized };
}

/**
 * The Sandbox environment of a descriptor, with the values of now. A Repo-defined environment gets the image and the
 * template of the default environment, and the values of its secrets from `sandbox.repo_secrets`. Throws a clear error
 * when the Instance config no longer has the environment, or no longer allows a Sandbox secret.
 */
export function resolveEnvironment(settings: Settings, descriptor: EnvironmentDescriptor): SandboxEnvironment {
	if (descriptor.kind === "config") {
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

/**
 * The Sandbox environment of a subagent's workspace, with the values of now. `value` is the descriptor that the durable
 * workspace document keeps. Throws a clear error when the document has no descriptor, as a workspace from before the
 * descriptor has none, and when `resolveEnvironment` throws.
 */
export function resolveWorkspaceEnvironment(settings: Settings, value: unknown): SandboxEnvironment {
	const descriptor = descriptorOf(value);
	if (!descriptor) throw new Error("The workspace has no Sandbox environment. It started before an upgrade of the Instance.");
	return resolveEnvironment(settings, descriptor);
}

/** The descriptor in a durable value; `undefined` when it holds none. */
function descriptorOf(value: unknown): EnvironmentDescriptor | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.name !== "string") return undefined;
	if (record.kind === "config") return { kind: "config", name: record.name };
	if (record.kind !== "repo" || (record.network !== "on" && record.network !== "off")) return undefined;
	if (!Array.isArray(record.secrets) || !record.secrets.every((s) => typeof s === "string")) return undefined;
	if (record.setup !== undefined && typeof record.setup !== "string") return undefined;
	return {
		kind: "repo",
		name: record.name,
		...(record.setup !== undefined && { setup: record.setup }),
		network: record.network,
		secrets: [...record.secrets],
	};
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

/** The environment of the Instance config that `name` names. */
function mustEnvironment(settings: Settings, name: string): SandboxEnvironment {
	const environment = settings.environments.get(name);
	if (!environment) throw new Error(`No Sandbox environment named ${name}`);
	return environment;
}

// The Repo config module reads `.open-ship/config.yml` from a Repo through the Forge and validates it. The file sets
// how each Agent behaves in that Repo. A Repo without the file gets the Default Repo config of the Instance config, and
// with no Default Repo config it gets no automatic Runs.
import { parse } from "yaml";
import type { Forge, RepoRef } from "../forge/forge.ts";
import type { SandboxNetwork } from "../instance-config/instance-config.ts";
import { oneOf } from "../shared/validation.ts";

export const REVIEW_LEVELS = ["quick", "standard", "deep"] as const;
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];

export const REPO_CONFIG_PATH = ".open-ship/config.yml";

export const REVIEW_TRIGGERS = ["once", "every-push", "manual"] as const;
export type ReviewTrigger = (typeof REVIEW_TRIGGERS)[number];

export const STEWARD_MODES = ["off", "manual", "on", "on-drafts"] as const;
export type StewardMode = (typeof STEWARD_MODES)[number];

/**
 * When the Steward merges the base branch into the head branch. `conflict`: only to resolve a merge conflict.
 * `behind`: also when the head branch is behind the base branch, at most once for each base-branch push. `never`: it
 * posts one comment for each conflict and pushes no merge.
 */
export const UPDATE_BRANCH_MODES = ["conflict", "behind", "never"] as const;
export type UpdateBranchMode = (typeof UPDATE_BRANCH_MODES)[number];

/**
 * The Sandbox size that a Repo asks for. Only the `remote` backend reads it: it sends it to the Sandbox service as the
 * `size` field of the create request. The service sets what each size is.
 */
export const SANDBOX_SIZES = ["standard", "large"] as const;
export type SandboxSize = (typeof SANDBOX_SIZES)[number];

export interface RepoConfig {
	readonly review: {
		readonly trigger: ReviewTrigger;
		/** `undefined`: the Review level of the Instance config. */
		readonly level: ReviewLevel | undefined;
	};
	readonly steward: {
		readonly mode: StewardMode;
		/** Author filters, as GitHub logins in lower case. An empty `include` list lets every author in. */
		readonly authors: { readonly include: readonly string[]; readonly exclude: readonly string[] };
		/** The Sandbox environment of the Instance config that Steward rounds use; `undefined`: the default one. */
		readonly environment: string | undefined;
		/**
		 * The Sandbox environment that the Repo config defines for its own Steward rounds, in place of `environment`;
		 * `undefined`: none. Only an Instance config with `sandbox.repo_environments: true` allows it.
		 */
		readonly sandbox: RepoSandbox | undefined;
		/**
		 * Bot logins in lower case, without the `[bot]` suffix. A review comment or a review from one of these bots
		 * wakes the Steward session, which pushes a fix when one fits and never replies to the bot.
		 */
		readonly bots: readonly string[];
		readonly updateBranch: UpdateBranchMode;
		/** `steward.sandbox_size`; `undefined` when the key is not set, and the create request then has no size. */
		readonly sandboxSize: SandboxSize | undefined;
	};
	/**
	 * Spend limits in US dollars: per calendar month (UTC), except `stewardPerPullRequest`. `undefined` means no limit
	 * from the Repo.
	 */
	readonly spendLimits: {
		readonly review: number | undefined;
		readonly steward: number | undefined;
		/** Per pull request, over the whole life of its Steward sessions. */
		readonly stewardPerPullRequest: number | undefined;
		readonly approvals: number | undefined;
	};
}

/** `steward.sandbox`: a setup script, the names of Sandbox secrets (never values) and the network of a Steward round. */
export interface RepoSandbox {
	/** A shell script that runs in the workspace at the start of each round, before the model's first command. */
	readonly setup: string | undefined;
	/** Names of Sandbox secrets that `sandbox.repo_secrets` of the Instance config allows. */
	readonly secrets: readonly string[];
	readonly network: SandboxNetwork;
}

export type RepoConfigResult =
	| { readonly ok: true; readonly config: RepoConfig }
	| { readonly ok: false; readonly errors: readonly string[] };

export type LoadedRepoConfig =
	| { readonly kind: "missing" }
	| { readonly kind: "invalid"; readonly errors: readonly string[] }
	| {
			readonly kind: "ok";
			readonly config: RepoConfig;
			/** True when the Repo has no Repo config file and the config is the Default Repo config. */
			readonly fromDefaults?: true;
	  };

/** The Spend limits of a loaded Repo config; `undefined` when the Repo has no valid Repo config. */
export function spendLimitsOf(loaded: LoadedRepoConfig): RepoConfig["spendLimits"] | undefined {
	return loaded.kind === "ok" ? loaded.config.spendLimits : undefined;
}

/** What the Repo config is checked against besides its own schema. */
export interface RepoConfigOptions {
	/**
	 * The names of the Sandbox environments that the Instance config defines. With it, `steward.environment` must name
	 * one of them; without it, any name is valid.
	 */
	readonly environments?: readonly string[];
	/**
	 * Set when the Instance config turns on `sandbox.repo_environments`: then `steward.sandbox` is a known key, and each
	 * name in `steward.sandbox.secrets` must be in `secrets`, the Sandbox secrets of `sandbox.repo_secrets`. Without
	 * it, `steward.sandbox` is an unknown key.
	 */
	readonly repoEnvironments?: { readonly secrets: readonly string[] };
}

/**
 * Read and validate the Repo config at `ref`. With no file, the Repo gets `defaults`, the Default Repo config of the
 * Instance config, when there is one. A file replaces the Default Repo config completely.
 */
export async function loadRepoConfig(
	forge: Forge,
	repo: RepoRef,
	ref: string,
	defaults?: RepoConfig,
	options: RepoConfigOptions = {},
): Promise<LoadedRepoConfig> {
	const text = await forge.readFile(repo, REPO_CONFIG_PATH, ref);
	if (text === undefined) return defaults ? { kind: "ok", config: defaults, fromDefaults: true } : { kind: "missing" };
	const result = parseRepoConfig(text, options);
	return result.ok ? { kind: "ok", config: result.config } : { kind: "invalid", errors: result.errors };
}

/** Reads the Repo config of a Repo at a ref, with the Default Repo config and the options of the Instance config. */
export type RepoConfigLoader = (repo: RepoRef, ref: string) => Promise<LoadedRepoConfig>;

/** A `loadRepoConfig` with the Default Repo config and the options of the Instance config bound to it. */
export function repoConfigLoader(forge: Forge, defaults: RepoConfig | undefined, options: RepoConfigOptions): RepoConfigLoader {
	return (repo, ref) => loadRepoConfig(forge, repo, ref, defaults, options);
}

/** Parse and validate the text of a Repo config. Each error names the key it is about. */
export function parseRepoConfig(text: string, options: RepoConfigOptions = {}): RepoConfigResult {
	let raw: unknown;
	try {
		raw = parse(text);
	} catch (error) {
		return { ok: false, errors: [`The file is not valid YAML: ${(error as Error).message.split("\n")[0]}`] };
	}
	return readRepoConfig(raw, options);
}

/**
 * Validate a Repo config that is already parsed from YAML: the content of a Repo config file, or the Default Repo
 * config (`repo_defaults` in the Instance config).
 */
export function readRepoConfig(raw: unknown, options: RepoConfigOptions = {}): RepoConfigResult {
	const errors: string[] = [];
	const top = object(errors, "", raw ?? {}, ["version", "review", "steward", "spend_limits"]) ?? {};
	if (top.version !== undefined && top.version !== 1) errors.push("`version`: must be 1");

	const review = object(errors, "review", top.review ?? {}, ["trigger", "level"]) ?? {};
	const stewardKeys = [
		"mode",
		"authors",
		"bots",
		"environment",
		"update_branch",
		"sandbox_size",
		...(options.repoEnvironments ? ["sandbox"] : []),
	];
	const steward = object(errors, "steward", top.steward ?? {}, stewardKeys) ?? {};
	if (steward.sandbox !== undefined && steward.environment !== undefined && options.repoEnvironments) {
		errors.push("`steward.sandbox`: set steward.sandbox or steward.environment, not both");
	}
	const authors = object(errors, "steward.authors", steward.authors ?? {}, ["include", "exclude"]) ?? {};
	const limits =
		object(errors, "spend_limits", top.spend_limits ?? {}, ["review", "steward", "steward_per_pull_request", "approvals"]) ??
		{};

	const config: RepoConfig = {
		review: {
			trigger: oneOf(errors, label("review.trigger"), review.trigger, REVIEW_TRIGGERS, "once"),
			level: review.level === undefined ? undefined : oneOf(errors, label("review.level"), review.level, REVIEW_LEVELS, "standard"),
		},
		steward: {
			mode: oneOf(errors, label("steward.mode"), steward.mode, STEWARD_MODES, "off"),
			authors: {
				include: logins(errors, "steward.authors.include", authors.include),
				exclude: logins(errors, "steward.authors.exclude", authors.exclude),
			},
			environment: environment(errors, steward.environment, options.environments),
			sandbox: options.repoEnvironments ? repoSandbox(errors, steward.sandbox, options.repoEnvironments.secrets) : undefined,
			bots: botLogins(errors, "steward.bots", steward.bots),
			updateBranch: oneOf(errors, label("steward.update_branch"), steward.update_branch, UPDATE_BRANCH_MODES, "conflict"),
			sandboxSize:
				steward.sandbox_size === undefined
					? undefined
					: oneOf(errors, label("steward.sandbox_size"), steward.sandbox_size, SANDBOX_SIZES, "standard"),
		},
		spendLimits: {
			review: amount(errors, "spend_limits.review", limits.review),
			steward: amount(errors, "spend_limits.steward", limits.steward),
			stewardPerPullRequest: amount(errors, "spend_limits.steward_per_pull_request", limits.steward_per_pull_request),
			approvals: amount(errors, "spend_limits.approvals", limits.approvals),
		},
	};
	return errors.length === 0 ? { ok: true, config } : { ok: false, errors };
}

type Raw = Record<string, unknown>;

function label(path: string): string {
	return path === "" ? "The file" : `\`${path}\``;
}

function object(errors: string[], path: string, value: unknown, keys: readonly string[]): Raw | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		errors.push(`${label(path)}: must be a mapping`);
		return undefined;
	}
	for (const key of Object.keys(value)) {
		if (!keys.includes(key)) {
			const full = path ? `${path}.${key}` : key;
			errors.push(`\`${full}\`: unknown key (known keys here: ${keys.join(", ")})`);
		}
	}
	return value as Raw;
}


function logins(errors: string[], path: string, value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === "")) {
		errors.push(`${label(path)}: must be a list of GitHub logins`);
		return [];
	}
	return value.map((v: string) => v.trim().toLowerCase());
}

function environment(errors: string[], value: unknown, known: readonly string[] | undefined): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim() === "") {
		errors.push(`${label("steward.environment")}: must be the name of a Sandbox environment`);
		return undefined;
	}
	if (known !== undefined && !known.includes(value)) {
		errors.push(
			`${label("steward.environment")}: the Instance config defines no Sandbox environment \`${value}\` (defined: ${known.join(", ")})`,
		);
		return undefined;
	}
	return value;
}

/** `steward.sandbox`. Each secret name must be one of `allowed`, the Sandbox secrets of the Instance config. */
function repoSandbox(errors: string[], value: unknown, allowed: readonly string[]): RepoSandbox | undefined {
	if (value === undefined) return undefined;
	const raw = object(errors, "steward.sandbox", value, ["setup", "secrets", "network"]);
	if (!raw) return undefined;
	let setup: string | undefined;
	if (raw.setup !== undefined) {
		if (typeof raw.setup !== "string" || raw.setup.trim() === "") errors.push(`${label("steward.sandbox.setup")}: must be a shell script`);
		else setup = raw.setup;
	}
	const secrets: string[] = [];
	if (raw.secrets !== undefined) {
		if (!Array.isArray(raw.secrets)) errors.push(`${label("steward.sandbox.secrets")}: must be a list of Sandbox secret names`);
		else {
			raw.secrets.forEach((name: unknown, index: number) => {
				const path = label(`steward.sandbox.secrets[${index}]`);
				if (typeof name !== "string" || name.trim() === "") errors.push(`${path}: must be the name of a Sandbox secret`);
				else if (!allowed.includes(name)) {
					const list = allowed.length === 0 ? "it allows none" : `allowed: ${allowed.join(", ")}`;
					errors.push(`${path}: the Instance config allows no Sandbox secret \`${name}\` in sandbox.repo_secrets (${list})`);
				} else secrets.push(name);
			});
		}
	}
	let network: SandboxNetwork = "on";
	if (raw.network === false || raw.network === "off") network = "off";
	else if (raw.network !== undefined && raw.network !== true && raw.network !== "on") errors.push(`${label("steward.sandbox.network")}: must be on or off`);
	return { setup, secrets, network };
}

/** Bot logins as GitHub shows them without the `[bot]` suffix, such as `dependabot` for `dependabot[bot]`. */
function botLogins(errors: string[], path: string, value: unknown): string[] {
	const list = logins(errors, path, value);
	const suffixed = list.filter((login) => login.endsWith("[bot]"));
	if (suffixed.length > 0) {
		errors.push(`${label(path)}: list each bot login without the \`[bot]\` suffix: \`${suffixed[0]!.slice(0, -5)}\`, not \`${suffixed[0]}\``);
		return [];
	}
	return list;
}

/** The login of a bot as `steward.bots` lists it: lower case, without the `[bot]` suffix. */
export function botLogin(login: string): string {
	return login.toLowerCase().replace(/\[bot\]$/, "");
}

function amount(errors: string[], path: string, value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		errors.push(`${label(path)}: must be a number of US dollars, 0 or more`);
		return undefined;
	}
	return value;
}

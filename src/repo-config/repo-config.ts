// The Repo config module reads `.open-ship/config.yml` from a Repo through the Forge and validates it. The file sets
// how each Agent behaves in that Repo. A Repo without the file gets the Default Repo config of the Instance config, and
// with no Default Repo config it gets no automatic Runs.
import { parse } from "yaml";
import type { Forge, RepoRef } from "../forge/forge.ts";
import { oneOf } from "../shared/validation.ts";

export const REVIEW_LEVELS = ["quick", "standard", "deep"] as const;
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];

export const REPO_CONFIG_PATH = ".open-ship/config.yml";

export const REVIEW_TRIGGERS = ["once", "every-push", "manual"] as const;
export type ReviewTrigger = (typeof REVIEW_TRIGGERS)[number];

export const STEWARD_MODES = ["off", "manual", "on", "on-drafts"] as const;
export type StewardMode = (typeof STEWARD_MODES)[number];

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
		/**
		 * Bot logins in lower case, without the `[bot]` suffix. A review comment or a review from one of these bots
		 * wakes the Steward session, which pushes a fix when one fits and never replies to the bot.
		 */
		readonly bots: readonly string[];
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

/**
 * Read and validate the Repo config at `ref`. With no file, the Repo gets `defaults`, the Default Repo config of the
 * Instance config, when there is one. A file replaces the Default Repo config completely.
 */
export async function loadRepoConfig(forge: Forge, repo: RepoRef, ref: string, defaults?: RepoConfig): Promise<LoadedRepoConfig> {
	const text = await forge.readFile(repo, REPO_CONFIG_PATH, ref);
	if (text === undefined) return defaults ? { kind: "ok", config: defaults, fromDefaults: true } : { kind: "missing" };
	const result = parseRepoConfig(text);
	return result.ok ? { kind: "ok", config: result.config } : { kind: "invalid", errors: result.errors };
}

/** Parse and validate the text of a Repo config. Each error names the key it is about. */
export function parseRepoConfig(text: string): RepoConfigResult {
	let raw: unknown;
	try {
		raw = parse(text);
	} catch (error) {
		return { ok: false, errors: [`The file is not valid YAML: ${(error as Error).message.split("\n")[0]}`] };
	}
	return readRepoConfig(raw);
}

/**
 * Validate a Repo config that is already parsed from YAML: the content of a Repo config file, or the Default Repo
 * config (`repo_defaults` in the Instance config).
 */
export function readRepoConfig(raw: unknown): RepoConfigResult {
	const errors: string[] = [];
	const top = object(errors, "", raw ?? {}, ["version", "review", "steward", "spend_limits"]) ?? {};
	if (top.version !== undefined && top.version !== 1) errors.push("`version`: must be 1");

	const review = object(errors, "review", top.review ?? {}, ["trigger", "level"]) ?? {};
	const steward = object(errors, "steward", top.steward ?? {}, ["mode", "authors", "bots"]) ?? {};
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
			bots: botLogins(errors, "steward.bots", steward.bots),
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

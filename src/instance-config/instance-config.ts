// The Instance config module loads and validates the Instance config file. Secrets never live in the file:
// it names the environment variables that hold them, and this module reads those variables at load time.
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join as joinPath, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { defaultPolicyFile, parsePolicy, type PolicyFile, type PolicyMode } from "../approvals/policy.ts";
import { type RepoConfigOptions, readRepoConfig, type RepoConfig, REVIEW_LEVELS, type ReviewLevel } from "../repo-config/repo-config.ts";

export { REVIEW_LEVELS, type ReviewLevel };

/** `deep_verifier` is optional: Deep Reviews verify with it when it is mapped, and with `verifier` when not. */
export const MODEL_ROLE_NAMES = ["lens", "verifier", "deep_verifier", "steward", "classifier"] as const;
export type ModelRoleName = (typeof MODEL_ROLE_NAMES)[number];

/** The role whose model an unmapped role uses: `verifier` and `steward` fall back to `lens`, `deep_verifier` to `verifier`. */
const ROLE_FALLBACKS: Partial<Record<ModelRoleName, ModelRoleName>> = { verifier: "lens", deep_verifier: "verifier", steward: "lens" };

/**
 * The Model role that does the job of `role`: `role` itself when the Instance config maps it, else the first mapped
 * role in its fallback chain. A role with no fallback (`classifier`) is returned as it is.
 */
export function mappedRole(roles: ReadonlySet<ModelRoleName>, role: ModelRoleName): ModelRoleName {
	let current = role;
	while (!roles.has(current)) {
		const next = ROLE_FALLBACKS[current];
		if (next === undefined) return role;
		current = next;
	}
	return current;
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const PROVIDER_APIS = ["openai-completions", "openai-responses", "anthropic-messages"] as const;
export type ProviderApi = (typeof PROVIDER_APIS)[number];

export interface ApiKeyCredential {
	readonly name: string;
	readonly type: "api_key";
	/** The environment variable that holds the key. */
	readonly env: string;
	/** The key, read from `env` at load time. */
	readonly key: string;
}

/** A Credential that uses a model subscription. `open-ship login <provider>` stores its sign-in. */
export interface SubscriptionCredential {
	readonly name: string;
	readonly type: "subscription";
	/** The pi-ai provider ID the sign-in belongs to, such as `anthropic` or `openai-codex`. */
	readonly provider: string;
}

export type Credential = ApiKeyCredential | SubscriptionCredential;

/** Where Subscription sign-ins are stored, and the key that encrypts them. */
export interface SignInSettings {
	/** The encrypted file on the data volume. */
	readonly file: string;
	/** The environment variable that holds the key. */
	readonly keyEnv: string;
	/** The key, read from `keyEnv` at load time; undefined when the variable is not set. */
	readonly key: string | undefined;
}

export const DEFAULT_SIGN_IN_KEY_ENV = "OPEN_SHIP_SIGN_IN_KEY";

/** A provider that the Instance config adds to pi-ai's built-in ones, such as an OpenAI-compatible server. */
export interface CustomProvider {
	readonly name: string;
	readonly baseUrl: string;
	readonly api: ProviderApi;
	readonly contextWindow: number;
	readonly maxTokens: number;
	/**
	 * The built-in pi-ai provider whose prices each model of this provider takes, by the same model ID. A Run's Spend then
	 * shows the model cost when the server reports none. `undefined`: the models cost 0 unless the server reports a cost.
	 */
	readonly pricesFrom: string | undefined;
}

export interface ModelRole {
	readonly name: ModelRoleName;
	readonly provider: string;
	readonly model: string;
	readonly credential: string | undefined;
	readonly thinking: ThinkingLevel | undefined;
	/**
	 * The model of this role for each provider of Personal sign-ins, by provider ID. A Run whose Payer has a Personal
	 * sign-in of one of these providers calls that model; empty when the role has no `personal` map.
	 */
	readonly personal: ReadonlyMap<string, string>;
}

export const PERSONAL_FALLBACKS = ["instance", "none", "payer"] as const;

/**
 * A GitHub login: 1 to 39 letters, digits and hyphens, with no hyphen at the start. GitHub refuses a double or a
 * trailing hyphen in a new login, but some old accounts have one, and the Control plane writes the login that GitHub gives.
 */
const GITHUB_LOGIN = /^(?=.{1,39}$)[a-z0-9][a-z0-9-]*$/i;

/** The folder on the data volume with one encrypted Personal sign-in file for each Member. */
export function personalSignInsFolder(dataDir: string): string {
	return joinPath(dataDir, "personal-sign-ins");
}

/**
 * What pays when the Payer has no working Personal sign-in: `instance`, the Instance Credential of the Model role;
 * `none`, nothing, and the Run does not start; `payer`, the Personal sign-in of the Fallback Payer. `fallbackPayer`
 * is the GitHub login of the Fallback Payer, in lower case.
 */
export type PersonalFallback =
	| { readonly fallback: "instance" | "none" }
	| { readonly fallback: "payer"; readonly fallbackPayer: string };

/** Members connect their own subscriptions on the dashboard (ADR 0004). */
export type PersonalSignInSettings = PersonalFallback & {
	/** The folder on the data volume with one encrypted file for each Member. */
	readonly folder: string;
};

/** The fallback of `settings`, with no other setting. */
export function personalFallback(settings: PersonalFallback): PersonalFallback {
	return settings.fallback === "payer" ? { fallback: "payer", fallbackPayer: settings.fallbackPayer } : { fallback: settings.fallback };
}

/** True when Personal sign-ins are on with `fallback: none` or `payer`: the Instance Credential then pays for nothing. */
export function instanceNeverPays(settings: PersonalFallback | undefined): boolean {
	return settings !== undefined && settings.fallback !== "instance";
}

/** A service that the Instance calls with a bearer token, such as the token broker or the Sandbox service. */
export interface ServiceSettings {
	/** The base URL of the service, with no slash at the end. */
	readonly url: string;
	/** The environment variable that holds the bearer token. */
	readonly tokenEnv: string;
	readonly token: string;
}

/**
 * A token broker of a Control plane (ADR 0008): it holds the GitHub App and gives this Instance installation tokens, so
 * the Instance holds no App private key and makes no App JWT. Its bearer token is the Instance token. The protocol is
 * in `docs/hosting/token-broker.md`.
 */
export type TokenBrokerSettings = ServiceSettings;

/** The GitHub App keys, or a token broker in place of them. */
export type GitHubSettings = {
	readonly webhookSecret: string;
	/** REST API base URL; set for GitHub Enterprise Server. */
	readonly baseUrl: string | undefined;
	/** The folder in the data folder that the app comes from, when the Instance config sets no `github.app_id`. */
	readonly savedIn?: string;
} & (
	| { readonly appId: string; readonly privateKey: string; readonly tokenBroker?: undefined }
	| { readonly tokenBroker: TokenBrokerSettings; readonly appId?: undefined; readonly privateKey?: undefined }
);

export const SANDBOX_BACKENDS = ["docker", "local", "e2b", "sprites", "remote"] as const;
export type SandboxBackendName = (typeof SANDBOX_BACKENDS)[number];

export const SANDBOX_NETWORKS = ["on", "off"] as const;
export type SandboxNetwork = (typeof SANDBOX_NETWORKS)[number];

/**
 * A Sandbox environment: what a Sandbox starts with. Its variables carry secrets that the Operator names on purpose
 * (ADR 0005); model-written commands can read them and send them out.
 */
export interface SandboxEnvironment {
	readonly name: string;
	/** Docker image of the Sandbox; it needs git. Only the `docker` backend uses it. */
	readonly image: string;
	/** E2B template ID of the Sandbox; it needs git. Only the `e2b` backend uses it. */
	readonly template: string;
	/** A shell script that runs in the workspace at the start of each round, before the model's first command. */
	readonly setup: string | undefined;
	/** The variables that each command in the Sandbox gets, by name, with values from the Instance environment. */
	readonly env: Readonly<Record<string, string>>;
	/**
	 * `off`: the Sandbox has no network (on `e2b`: no internet access; on `sprites`: a network policy that denies every
	 * domain; on `remote`: the Sandbox service must enforce it). The `local` backend cannot turn it off.
	 */
	readonly network: SandboxNetwork;
}

/** The name of the environment that the old `sandbox.image` key defines, and the default `default_environment`. */
export const DEFAULT_SANDBOX_ENVIRONMENT = "default";

/**
 * Where Steward sessions run commands. `local` is for development and tests only: it does not isolate anything, so the
 * Instance config must set `allow_unsafe_local: true` to use it.
 */
export interface SandboxSettings {
	readonly backend: SandboxBackendName;
	/** The Operator accepts that the `local` backend runs model commands on the Instance host with no isolation. */
	readonly allowUnsafeLocal: boolean;
	/** The Sandbox environments by name. It always has the default environment. */
	readonly environments: ReadonlyMap<string, SandboxEnvironment>;
	/** The environment of a Repo whose Repo config selects none. */
	readonly defaultEnvironment: string;
	/** A Repo config can define the Sandbox environment of its own Steward rounds (`steward.sandbox`). */
	readonly repoEnvironments: boolean;
	/**
	 * The Sandbox secrets that `steward.sandbox.secrets` of a Repo config can name, by name, with values from the
	 * Instance environment.
	 */
	readonly repoSecrets: Readonly<Record<string, string>>;
	/** Docker memory limit, as `docker run --memory` takes it (for example `4g`). */
	readonly memory: string | undefined;
	/** Docker CPU limit, as `docker run --cpus` takes it. */
	readonly cpus: number | undefined;
	/** The Docker daemon of the `docker` backend on another host; `undefined` for the daemon that the Instance environment names. */
	readonly dockerHost: RemoteDockerHost | undefined;
	/** The E2B account of the `e2b` backend; `undefined` on the other backends. */
	readonly e2b: E2bSettings | undefined;
	/** The Fly account of the `sprites` backend; `undefined` on the other backends. */
	readonly sprites: SpritesSettings | undefined;
	/** The Sandbox service of the `remote` backend; `undefined` on the other backends. */
	readonly remote: RemoteSandboxSettings | undefined;
}

/**
 * The E2B account of the `e2b` backend (ADR 0006). Only the Instance's own E2B calls use the key: it never enters a
 * Sandbox.
 */
export interface E2bSettings {
	/** The environment variable that holds the E2B API key. */
	readonly apiKeyEnv: string;
	readonly apiKey: string;
	/** The domain of a self-hosted E2B; `undefined` for E2B's own service. */
	readonly domain: string | undefined;
}

/**
 * The Fly account of the `sprites` backend (ADR 0007). Only the Instance's own Sprites calls use the token: it never
 * enters a Sprite.
 */
export interface SpritesSettings {
	/** The environment variable that holds the Sprites token. */
	readonly tokenEnv: string;
	readonly token: string;
	/** The Sprites API, such as a proxy or a test server; `undefined` for Fly's own service. */
	readonly apiUrl: string | undefined;
}

/**
 * The Sandbox service of the `remote` backend, which talks the protocol of docs/steward/remote-sandbox-protocol.md. Only
 * the Instance's own calls to the service use the token: it never enters a Sandbox.
 */
export type RemoteSandboxSettings = ServiceSettings;

/** The variable that holds the bearer token of the Sandbox service when `sandbox.remote.token_env` names none. */
export const DEFAULT_REMOTE_SANDBOX_TOKEN_ENV = "REMOTE_SANDBOX_TOKEN";

/** The variable that holds the Sprites token when `sandbox.sprites.token_env` names none. */
export const DEFAULT_SPRITES_TOKEN_ENV = "SPRITES_TOKEN";

/** The variable that holds the E2B API key when `sandbox.e2b.api_key_env` names none. */
export const DEFAULT_E2B_API_KEY_ENV = "E2B_API_KEY";

/** The E2B template of a Sandbox environment that names none: E2B's own base template, which has git. */
export const DEFAULT_E2B_TEMPLATE = "base";

/**
 * A Docker daemon on another host (ADR 0006). Only the Instance's own docker commands get these settings: the TLS
 * files and the SSH key never enter a Sandbox.
 */
export interface RemoteDockerHost {
	/** An `ssh://`, `tcp://` or `unix://` URL, as `DOCKER_HOST` takes it. */
	readonly url: string;
	/** For `tcp://`: the absolute path of the folder with ca.pem, cert.pem and key.pem. TLS is required. */
	readonly certDir: string | undefined;
	/** For `ssh://`: the absolute path of the private key. `undefined`: the default keys of the ssh client. */
	readonly sshKeyFile: string | undefined;
}

/** The variables that the Instance gives its own docker commands to reach the daemon. No Sandbox environment may name them. */
export const DOCKER_SETTING_NAMES = ["DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_CONTEXT", "DOCKER_CONFIG"] as const;

export const DEFAULT_SANDBOX_IMAGE = "node:22-bookworm";

export const DASHBOARD_SIGN_INS = ["github", "proxy"] as const;

/** How people sign in to the dashboard (`dashboard.sign_in`). */
export type DashboardSignIn =
	| {
			/** GitHub OAuth through the GitHub App. */
			readonly kind: "github";
			/** Only members of this GitHub organization may sign in. */
			readonly organization: string;
			/** The OAuth client ID of the GitHub App. */
			readonly clientId: string;
			/** The OAuth client secret of the GitHub App, from `client_secret_env` or `client_secret_file`. */
			readonly clientSecret: string;
	  }
	| {
			/** A trusted proxy in front of the Instance checks who may sign in and names the GitHub login in a signed header. */
			readonly kind: "proxy";
			/** The secret that the proxy signs the header with, from `proxy_secret_env`. */
			readonly secret: string;
	  };

/** The read-only web dashboard. */
export interface DashboardSettings {
	readonly signIn: DashboardSignIn;
	/** The public URL of the Instance, for the OAuth callback and links. Default: the Host header of each request. */
	readonly publicUrl: string | undefined;
}

export interface InstanceConfig {
	readonly dataDir: string;
	readonly triggerPhrase: string;
	readonly server: { readonly host: string; readonly port: number };
	readonly github: GitHubSettings;
	readonly credentials: ReadonlyMap<string, Credential>;
	readonly signIns: SignInSettings;
	readonly providers: ReadonlyMap<string, CustomProvider>;
	readonly modelRoles: ReadonlyMap<ModelRoleName, ModelRole>;
	/** Connected Repos as `owner/name`, or `owner/*` for every Repo of an organization, lower case. */
	readonly repos: readonly string[];
	/** The Default Repo config: the Repo config of each connected Repo that has no Repo config file; `undefined` for none. */
	readonly repoDefaults: RepoConfig | undefined;
	/** The Default Policy: the Policy of each connected Repo that has no root Policy file; `undefined` for none. */
	readonly defaultPolicy: DefaultPolicy | undefined;
	/** Which Agents are on for the whole Instance. An Agent that is off starts no Runs and answers a Command with one comment. */
	readonly agents: AgentSwitches;
	/** Whether Open Ship posts tip comments, such as why it did not review a draft or a fork pull request. */
	readonly tips: boolean;
	readonly sandbox: SandboxSettings;
	/** Review defaults. Until the Repo config exists, every Repo uses them. */
	readonly review: { readonly level: ReviewLevel };
	/** The Instance Spend limit in US dollars per calendar month (UTC); `undefined` for no limit. */
	readonly spendLimit: number | undefined;
	/** The dashboard settings; `undefined` when the dashboard is off. */
	readonly dashboard: DashboardSettings | undefined;
	/** The Personal sign-in settings; `undefined` when Personal sign-ins are off. */
	readonly personalSignIns: PersonalSignInSettings | undefined;
}

/** The Default Policy as Approvals reads it: the root Policy from the YAML text of `default_policy`, with its mode. */
export interface DefaultPolicy extends PolicyFile {
	readonly mode: PolicyMode;
}

export const AGENT_NAMES = ["review", "steward", "approvals"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];
/** `true` when the Agent is on. */
export type AgentSwitches = Readonly<Record<AgentName, boolean>>;

export type Env = Readonly<Record<string, string | undefined>>;

/** The Instance config is invalid. `issues` lists every problem, each with the path of the key it concerns. */
export class InstanceConfigError extends Error {
	readonly source: string;
	readonly issues: readonly string[];

	constructor(source: string, issues: readonly string[]) {
		super(`Invalid Instance config ${source}:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
		this.name = "InstanceConfigError";
		this.source = source;
		this.issues = issues;
	}
}

/** The environment variable that can hold the whole Instance config, for a platform with no file editor. */
export const CONFIG_YAML_ENV = "OPEN_SHIP_CONFIG_YAML";

/** True when `OPEN_SHIP_CONFIG_YAML` holds the Instance config, so the config file is not read. */
export function configFromEnv(env: Env): boolean {
	const text = env[CONFIG_YAML_ENV];
	return text !== undefined && text.trim() !== "";
}

/** The name of the place that `loadInstanceConfig` reads: `OPEN_SHIP_CONFIG_YAML` when it is set, else `path`. */
export function instanceConfigSource(path: string, env: Env): string {
	return configFromEnv(env) ? CONFIG_YAML_ENV : path;
}

/**
 * Load the Instance config from `OPEN_SHIP_CONFIG_YAML` when it is set, else from the file at `path`. A relative path in a
 * config from the variable starts at the working directory, because no config file gives a folder. When the config sets
 * no `github.app_id`, the GitHub App that setup wrote to the data folder fills the `github` keys (`savedGitHubApp`).
 */
export async function loadInstanceConfig(path: string, env: Env): Promise<InstanceConfig> {
	let text: string;
	let options: { source: string; baseDir: string };
	if (configFromEnv(env)) {
		text = env[CONFIG_YAML_ENV]!;
		options = { source: CONFIG_YAML_ENV, baseDir: process.cwd() };
	} else {
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			throw new InstanceConfigError(path, [`cannot read the file: ${(error as Error).message}`]);
		}
		options = { source: path, baseDir: dirname(resolve(path)) };
	}
	let raw: unknown;
	try {
		raw = parse(text);
	} catch {
		// parseInstanceConfig reports the YAML error.
	}
	return parseInstanceConfig(text, env, { ...options, savedApp: await savedGitHubApp(raw, options.baseDir) });
}

/** The folder in the data folder where setup writes the GitHub App: `app.json` with the app ID, and the key files. */
export function githubAppFolder(dataDir: string): string {
	return joinPath(dataDir, "github-app");
}

/** The names of the files that setup writes to the GitHub App folder. */
export const GITHUB_APP_FILES = {
	info: "app.json",
	privateKey: "private-key.pem",
	webhookSecret: "webhook-secret",
	clientSecret: "client-secret",
} as const;

/** The GitHub App that setup wrote to the data folder. */
export interface SavedGitHubApp {
	readonly folder: string;
	readonly appId: number;
	readonly privateKeyFile: string;
	readonly webhookSecretFile: string;
	/** The OAuth client ID of the app, for the dashboard sign-in, when `app.json` has it. */
	readonly clientId: string | undefined;
	/** The file with the OAuth client secret, when it exists. */
	readonly clientSecretFile: string | undefined;
}

/**
 * The GitHub App that setup wrote to `<data_dir>/github-app/`, when the raw Instance config `raw` sets no
 * `github.app_id`, and `app.json` with the app ID and both key files exist; else `undefined`. A relative `data_dir`
 * starts at `baseDir`. The Instance config loader and setup state both use it, so an Instance with such an app does not
 * wait for setup, and the Operator does not copy the app into the Instance config.
 */
export async function savedGitHubApp(raw: unknown, baseDir: string): Promise<SavedGitHubApp | undefined> {
	const top = raw ?? {};
	if (!isRaw(top)) return undefined;
	if (isRaw(top.github) && (top.github.app_id !== undefined || top.github.token_broker !== undefined)) return undefined;
	const folder = githubAppFolder(resolve(baseDir, typeof top.data_dir === "string" ? top.data_dir : DEFAULT_DATA_DIR));
	let info: unknown;
	try {
		info = JSON.parse(await readFile(joinPath(folder, GITHUB_APP_FILES.info), "utf8"));
	} catch {
		return undefined;
	}
	if (!isRaw(info) || typeof info.id !== "number" || !Number.isInteger(info.id)) return undefined;
	const privateKeyFile = joinPath(folder, GITHUB_APP_FILES.privateKey);
	const webhookSecretFile = joinPath(folder, GITHUB_APP_FILES.webhookSecret);
	const clientSecretFile = joinPath(folder, GITHUB_APP_FILES.clientSecret);
	if (!(await isFile(privateKeyFile)) || !(await isFile(webhookSecretFile))) return undefined;
	return {
		folder,
		appId: info.id,
		privateKeyFile,
		webhookSecretFile,
		clientId: typeof info.client_id === "string" && info.client_id !== "" ? info.client_id : undefined,
		clientSecretFile: (await isFile(clientSecretFile)) ? clientSecretFile : undefined,
	};
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

/**
 * The raw Instance config with the values of `app` in each `github` and `dashboard` key that it does not set. A secret
 * counts as set when the config sets its `_env` or its `_file` key.
 */
function withSavedApp(top: Raw, app: SavedGitHubApp | undefined): Raw {
	if (!app) return top;
	const unset = (raw: Raw, key: string) => raw[`${key}_env`] === undefined && raw[`${key}_file`] === undefined;
	const github = top.github ?? {};
	if (!isRaw(github)) return top;
	const result: Raw = {
		...top,
		github: {
			app_id: app.appId,
			...(unset(github, "private_key") && { private_key_file: app.privateKeyFile }),
			...(unset(github, "webhook_secret") && { webhook_secret_file: app.webhookSecretFile }),
			...github,
		},
	};
	// With proxy sign-in the dashboard uses no OAuth client of the app.
	if (isRaw(top.dashboard) && top.dashboard.sign_in !== "proxy") {
		const dashboard = top.dashboard;
		result.dashboard = {
			...(app.clientId !== undefined && { client_id: app.clientId }),
			...(app.clientSecretFile !== undefined && unset(dashboard, "client_secret") && { client_secret_file: app.clientSecretFile }),
			...dashboard,
		};
	}
	return result;
}

/**
 * `savedApp`: the GitHub App that setup wrote to the data folder (`savedGitHubApp`). It fills each `github` and
 * `dashboard` key of the app that the config does not set.
 */
export function parseInstanceConfig(
	text: string,
	env: Env,
	options: { source?: string; baseDir?: string; savedApp?: SavedGitHubApp } = {},
): InstanceConfig {
	const source = options.source ?? "(text)";
	let raw: unknown;
	try {
		raw = parse(text);
	} catch (error) {
		throw new InstanceConfigError(source, [`not valid YAML: ${(error as Error).message}`]);
	}
	const v = new Validator(env);
	const config = readConfig(v, raw, options.baseDir ?? process.cwd(), options.savedApp);
	if (v.issues.length > 0 || !config) throw new InstanceConfigError(source, v.issues);
	return config;
}

type Raw = Record<string, unknown>;

class Validator {
	readonly issues: string[] = [];
	readonly env: Env;

	constructor(env: Env) {
		this.env = env;
	}

	fail(path: string, message: string): undefined {
		this.issues.push(path ? `${path}: ${message}` : message);
		return undefined;
	}

	/** A mapping whose keys are names that the caller checks, such as the Sandbox environments. */
	mapping(path: string, value: unknown): Raw | undefined {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return this.fail(path, "must be a mapping");
		return value as Raw;
	}

	object(path: string, value: unknown, allowed: readonly string[]): Raw | undefined {
		if (this.mapping(path, value) === undefined) return undefined;
		for (const key of Object.keys(value as Raw)) {
			if (!allowed.includes(key)) this.fail(join(path, key), `unknown key (allowed: ${allowed.join(", ")})`);
		}
		return value as Raw;
	}

	string(path: string, value: unknown): string | undefined {
		if (typeof value !== "string" || value.trim() === "") return this.fail(path, "must be a non-empty string");
		return value;
	}

	optionalString(path: string, value: unknown): string | undefined {
		return value === undefined ? undefined : this.string(path, value);
	}

	oneOf<T extends string>(path: string, value: unknown, options: readonly T[]): T | undefined {
		if (typeof value !== "string" || !options.includes(value as T)) {
			return this.fail(path, `must be one of: ${options.join(", ")}`);
		}
		return value as T;
	}

	integer(path: string, value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
		if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
			return this.fail(path, `must be an integer from ${min} to ${max}`);
		}
		return value;
	}

	/**
	 * A secret from `<key>_env` (the environment variable that holds it) or `<key>_file` (a file that holds it, relative to
	 * the config file). `open-ship setup` writes the GitHub App keys as files.
	 */
	secretOf(path: string, raw: Raw, key: string, baseDir: string): string | undefined {
		const envKey = `${key}_env`;
		const fileKey = `${key}_file`;
		if (raw[fileKey] === undefined) return this.secret(join(path, envKey), raw[envKey])?.value;
		if (raw[envKey] !== undefined) return this.fail(join(path, fileKey), `set ${envKey} or ${fileKey}, not both`);
		const file = this.string(join(path, fileKey), raw[fileKey]);
		if (file === undefined) return undefined;
		let value: string;
		try {
			value = readFileSync(resolve(baseDir, file), "utf8");
		} catch (error) {
			return this.fail(join(path, fileKey), `cannot read the file: ${(error as Error).message}`);
		}
		if (value.trim() === "") return this.fail(join(path, fileKey), "the file is empty");
		return value;
	}

	/** The value of the environment variable that `path` names. */
	secret(path: string, value: unknown): { env: string; value: string } | undefined {
		const name = this.string(path, value);
		if (name === undefined) return undefined;
		const secret = this.env[name];
		if (secret === undefined || secret === "") {
			return this.fail(path, `the environment variable ${name} is not set`);
		}
		return { env: name, value: secret };
	}
}

function isRaw(value: unknown): value is Raw {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function join(path: string, key: string | number): string {
	return typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${key}` : key;
}

const TOP_KEYS = [
	"data_dir",
	"trigger_phrase",
	"server",
	"github",
	"credentials",
	"sign_in_key_env",
	"providers",
	"model_roles",
	"repos",
	"repo_defaults",
	"default_policy",
	"agents",
	"tips",
	"review",
	"sandbox",
	"spend_limit",
	"dashboard",
	"personal_sign_ins",
];

/** The data folder when the Instance config sets no `data_dir`, relative to the folder of the config. */
export const DEFAULT_DATA_DIR = "./data";
/** The address and port of the HTTP server when the Instance config sets no `server` keys. */
export const DEFAULT_SERVER_HOST = "0.0.0.0";
export const DEFAULT_SERVER_PORT = 3000;

function readConfig(v: Validator, raw: unknown, baseDir: string, savedApp: SavedGitHubApp | undefined): InstanceConfig | undefined {
	const read = v.object("", raw ?? {}, TOP_KEYS);
	if (!read) return undefined;
	const top = withSavedApp(read, savedApp);

	const dataDir = resolve(baseDir, v.string("data_dir", top.data_dir ?? DEFAULT_DATA_DIR) ?? ".");
	const triggerPhrase = v.string("trigger_phrase", top.trigger_phrase ?? "@open-ship") ?? "@open-ship";
	const server = readServer(v, top.server ?? {});
	const github = readGitHub(v, top.github, baseDir);
	const credentials = readCredentials(v, top.credentials ?? {});
	const personalSignIns = readPersonalSignIns(v, top.personal_sign_ins, dataDir);
	const signIns = readSignIns(v, top.sign_in_key_env, dataDir, credentials, personalSignIns !== undefined);
	const providers = readProviders(v, top.providers ?? {});
	const modelRoles = readModelRoles(v, top.model_roles, credentials, providers, instanceNeverPays(personalSignIns));
	const repos = readRepos(v, top.repos);
	const switches = v.object("agents", top.agents ?? {}, AGENT_NAMES) ?? {};
	const agents = Object.fromEntries(AGENT_NAMES.map((name) => [name, readOnOff(v, `agents.${name}`, switches[name])])) as Record<AgentName, boolean>;
	const tips = readOnOff(v, "tips", top.tips);
	const review = readReview(v, top.review ?? {});
	const sandbox = readSandbox(v, top.sandbox ?? {}, instanceSecretNames(top, credentials, signIns), baseDir);
	const repoDefaults = readRepoDefaults(v, top.repo_defaults, repoConfigCheckOptions(sandbox));
	const defaultPolicy = readDefaultPolicy(v, top.default_policy);
	const spendLimit = readSpendLimit(v, top.spend_limit);
	const dashboard = readDashboard(v, top.dashboard, baseDir);
	if (personalSignIns && top.dashboard === undefined) {
		v.fail("personal_sign_ins", "needs the dashboard block: Members connect their Personal sign-ins on the dashboard");
	}
	if (!github) return undefined;
	return {
		dataDir,
		triggerPhrase,
		server,
		github: savedApp ? { ...github, savedIn: savedApp.folder } : github,
		credentials,
		signIns,
		providers,
		modelRoles,
		repos,
		repoDefaults,
		defaultPolicy,
		agents,
		tips,
		review,
		sandbox,
		spendLimit,
		dashboard,
		personalSignIns,
	};
}

function readPersonalSignIns(v: Validator, raw: unknown, dataDir: string): PersonalSignInSettings | undefined {
	if (raw === undefined) return undefined;
	const settings = v.object("personal_sign_ins", raw ?? {}, ["fallback", "fallback_payer"]) ?? {};
	const fallback = v.oneOf("personal_sign_ins.fallback", settings.fallback ?? "instance", PERSONAL_FALLBACKS) ?? "instance";
	const folder = personalSignInsFolder(dataDir);
	const login = v.optionalString("personal_sign_ins.fallback_payer", settings.fallback_payer);
	if (fallback !== "payer") {
		if (login !== undefined) v.fail("personal_sign_ins.fallback_payer", `is only for fallback: payer (fallback: ${fallback})`);
		return { fallback, folder };
	}
	if (login === undefined) {
		v.fail("personal_sign_ins.fallback_payer", "is required with fallback: payer: give the GitHub login of the Member whose Personal sign-in pays");
		// The Instance config is refused. `none` keeps the other checks as they are with `payer`: the Instance Credential pays for nothing.
		return { fallback: "none", folder };
	}
	if (!GITHUB_LOGIN.test(login)) v.fail("personal_sign_ins.fallback_payer", `is not a GitHub login: ${login}`);
	return { fallback, fallbackPayer: login.toLowerCase(), folder };
}

function readDashboard(v: Validator, raw: unknown, baseDir: string): DashboardSettings | undefined {
	if (raw === undefined) return undefined;
	const dashboard = v.object("dashboard", raw, [
		"sign_in",
		"organization",
		"client_id",
		"client_secret_env",
		"client_secret_file",
		"proxy_secret_env",
		"public_url",
	]);
	if (!dashboard) return undefined;
	const kind = v.oneOf("dashboard.sign_in", dashboard.sign_in ?? "github", DASHBOARD_SIGN_INS);
	const publicUrl = readUrl(v, "dashboard.public_url", dashboard.public_url);
	if (kind === "proxy") {
		for (const key of ["organization", "client_id", "client_secret_env", "client_secret_file"]) {
			if (dashboard[key] !== undefined) v.fail(`dashboard.${key}`, "is not used with sign_in: proxy, because the proxy checks who may sign in");
		}
		const secret = v.secret("dashboard.proxy_secret_env", dashboard.proxy_secret_env)?.value;
		return secret === undefined ? undefined : { signIn: { kind: "proxy", secret }, publicUrl };
	}
	if (dashboard.proxy_secret_env !== undefined) v.fail("dashboard.proxy_secret_env", "is used only with sign_in: proxy");
	const organization = v.string("dashboard.organization", dashboard.organization);
	const clientId = v.string("dashboard.client_id", dashboard.client_id);
	const clientSecret = v.secretOf("dashboard", dashboard, "client_secret", baseDir)?.trim();
	if (!kind || !organization || !clientId || !clientSecret) return undefined;
	return { signIn: { kind: "github", organization, clientId, clientSecret }, publicUrl };
}

function readSpendLimit(v: Validator, raw: unknown): number | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
		return v.fail("spend_limit", "must be a number of US dollars, 0 or more");
	}
	return raw;
}

/** `secrets`: the variables that hold the Instance's own secrets, which no Sandbox environment may name. */
function readSandbox(v: Validator, raw: unknown, secrets: ReadonlyMap<string, string>, baseDir: string): SandboxSettings {
	const sandbox =
		v.object("sandbox", raw, [
			"backend",
			"allow_unsafe_local",
			"image",
			"memory",
			"cpus",
			"environments",
			"default_environment",
			"repo_environments",
			"repo_secrets",
			"docker_host",
			"docker_cert_dir",
			"docker_ssh_key_file",
			"e2b",
			"sprites",
			"remote",
		]) ?? {};
	const cpus = sandbox.cpus;
	if (cpus !== undefined && (typeof cpus !== "number" || !(cpus > 0))) v.fail("sandbox.cpus", "must be a number above 0");
	const backend = v.oneOf("sandbox.backend", sandbox.backend ?? "docker", SANDBOX_BACKENDS) ?? "docker";
	const allowUnsafeLocal = sandbox.allow_unsafe_local ?? false;
	if (typeof allowUnsafeLocal !== "boolean") v.fail("sandbox.allow_unsafe_local", "must be true or false");
	else if (backend === "local" && !allowUnsafeLocal) {
		v.fail(
			"sandbox.backend",
			"local runs model commands on this host with no isolation; set sandbox.allow_unsafe_local: true to use it (development and tests only)",
		);
	}
	const { sizedBy } = BACKEND_KEYS[backend];
	if (sizedBy !== undefined) {
		for (const key of ["memory", "cpus"]) {
			if (sandbox[key] !== undefined) v.fail(`sandbox.${key}`, `applies only to the docker backend; on the ${backend} backend ${sizedBy}`);
		}
	}
	const environments = readEnvironments(v, sandbox, secrets, backend);
	const defaultEnvironment =
		v.string("sandbox.default_environment", sandbox.default_environment ?? DEFAULT_SANDBOX_ENVIRONMENT) ?? DEFAULT_SANDBOX_ENVIRONMENT;
	if (sandbox.default_environment !== undefined && !environments.has(defaultEnvironment)) {
		v.fail("sandbox.default_environment", `names no Sandbox environment (defined: ${[...environments.keys()].join(", ")})`);
	}
	const repoEnvironments = sandbox.repo_environments ?? false;
	if (typeof repoEnvironments !== "boolean") v.fail("sandbox.repo_environments", "must be true or false");
	if (sandbox.repo_secrets !== undefined && repoEnvironments !== true) {
		v.fail("sandbox.repo_secrets", "applies only with sandbox.repo_environments: true");
	}
	const repoSecrets = readEnvironmentVariables(v, "sandbox.repo_secrets", sandbox.repo_secrets, secrets);
	return {
		backend,
		allowUnsafeLocal: allowUnsafeLocal === true,
		environments,
		defaultEnvironment,
		repoEnvironments: repoEnvironments === true,
		repoSecrets,
		memory: v.optionalString("sandbox.memory", sandbox.memory),
		cpus: typeof cpus === "number" && cpus > 0 ? cpus : undefined,
		dockerHost: readDockerHost(v, sandbox, backend, baseDir),
		e2b: readE2b(v, sandbox, backend),
		sprites: readSprites(v, sandbox, backend),
		remote: readRemote(v, sandbox, backend),
	};
}

/** `sandbox.remote`: the URL of the Sandbox service and its bearer token. Both must be set when the backend is `remote`. */
function readRemote(v: Validator, sandbox: Raw, backend: SandboxBackendName): RemoteSandboxSettings | undefined {
	const remote = readAccount(v, sandbox, backend, "remote", ["url", "token_env"]);
	if (!remote) return undefined;
	const token = v.secret("sandbox.remote.token_env", remote.token_env ?? DEFAULT_REMOTE_SANDBOX_TOKEN_ENV);
	const url = readUrl(v, "sandbox.remote.url", remote.url, "is required on the remote backend: the base URL of the Sandbox service");
	return token && url !== undefined ? { url, tokenEnv: token.env, token: token.value } : undefined;
}

/**
 * An http or https URL with no slash at the end. With `required`, the message for a missing URL, the URL must be set;
 * without it, a missing URL gives `undefined`.
 */
function readUrl(v: Validator, path: string, raw: unknown, required?: string): string | undefined {
	if (raw === undefined) return required === undefined ? undefined : v.fail(path, required);
	const url = v.string(path, raw)?.replace(/\/+$/, "");
	if (url === undefined) return undefined;
	return /^https?:\/\/[^/]/.test(url) ? url : v.fail(path, "must be an http or https URL");
}

/** `sandbox.sprites`: the Sprites token and an optional API URL. The token must be set when the backend is `sprites`. */
function readSprites(v: Validator, sandbox: Raw, backend: SandboxBackendName): SpritesSettings | undefined {
	const sprites = readAccount(v, sandbox, backend, "sprites", ["token_env", "api_url"]);
	if (!sprites) return undefined;
	const token = v.secret("sandbox.sprites.token_env", sprites.token_env ?? DEFAULT_SPRITES_TOKEN_ENV);
	const apiUrl = v.optionalString("sandbox.sprites.api_url", sprites.api_url)?.replace(/\/+$/, "");
	if (apiUrl !== undefined && !/^https?:\/\//.test(apiUrl)) v.fail("sandbox.sprites.api_url", "must be an http or https URL");
	return token && { tokenEnv: token.env, token: token.value, apiUrl };
}

/**
 * The account keys of a hosted backend (`sandbox.e2b`, `sandbox.sprites`, `sandbox.remote`). On another backend they would have no
 * effect, so they are refused there, and the result is `undefined`.
 */
function readAccount(v: Validator, sandbox: Raw, backend: SandboxBackendName, owner: "e2b" | "sprites" | "remote", keys: readonly string[]): Raw | undefined {
	if (backend !== owner) {
		if (sandbox[owner] !== undefined) v.fail(`sandbox.${owner}`, `applies only to the ${owner} backend`);
		return undefined;
	}
	return v.object(`sandbox.${owner}`, sandbox[owner] ?? {}, keys) ?? {};
}

/** `sandbox.e2b`: the E2B API key and an optional domain. The key must be set when the backend is `e2b`. */
function readE2b(v: Validator, sandbox: Raw, backend: SandboxBackendName): E2bSettings | undefined {
	const e2b = readAccount(v, sandbox, backend, "e2b", ["api_key_env", "domain"]);
	if (!e2b) return undefined;
	const key = v.secret("sandbox.e2b.api_key_env", e2b.api_key_env ?? DEFAULT_E2B_API_KEY_ENV);
	const domain = v.optionalString("sandbox.e2b.domain", e2b.domain);
	return key && { apiKeyEnv: key.env, apiKey: key.value, domain };
}

/**
 * `sandbox.docker_host` and its keys. A `tcp://` host needs `docker_cert_dir`, because the Instance reaches a remote
 * daemon only over TLS. An `ssh://` host can name `docker_ssh_key_file`. Paths are relative to the config file.
 */
function readDockerHost(v: Validator, sandbox: Raw, backend: SandboxBackendName, baseDir: string): RemoteDockerHost | undefined {
	const keys = ["docker_host", "docker_cert_dir", "docker_ssh_key_file"].filter((key) => sandbox[key] !== undefined);
	if (keys.length === 0) return undefined;
	if (backend !== "docker") {
		for (const key of keys) v.fail(`sandbox.${key}`, "applies only to the docker backend");
		return undefined;
	}
	const url = v.string("sandbox.docker_host", sandbox.docker_host);
	if (url === undefined) return undefined;
	const scheme = /^(ssh|tcp|unix):\/\//.exec(url)?.[1];
	if (!scheme || !URL.canParse(url)) return v.fail("sandbox.docker_host", "must be an ssh://, tcp:// or unix:// URL");
	if (scheme !== "tcp" && sandbox.docker_cert_dir !== undefined) v.fail("sandbox.docker_cert_dir", "applies only to a tcp:// docker_host");
	if (scheme !== "ssh" && sandbox.docker_ssh_key_file !== undefined) {
		v.fail("sandbox.docker_ssh_key_file", "applies only to an ssh:// docker_host");
	}
	let certDir: string | undefined;
	if (scheme === "tcp") {
		if (sandbox.docker_cert_dir === undefined) {
			return v.fail("sandbox.docker_cert_dir", "is required with a tcp:// docker_host; the Instance reaches a remote Docker daemon only over TLS");
		}
		const dir = v.string("sandbox.docker_cert_dir", sandbox.docker_cert_dir);
		if (dir === undefined) return undefined;
		certDir = resolve(baseDir, dir);
		const missing = ["ca.pem", "cert.pem", "key.pem"].filter((name) => !readable(joinPath(certDir!, name)));
		if (missing.length > 0) return v.fail("sandbox.docker_cert_dir", `needs ca.pem, cert.pem and key.pem; cannot read ${missing.join(", ")}`);
	}
	let sshKeyFile: string | undefined;
	if (scheme === "ssh" && sandbox.docker_ssh_key_file !== undefined) {
		const file = v.string("sandbox.docker_ssh_key_file", sandbox.docker_ssh_key_file);
		if (file === undefined) return undefined;
		sshKeyFile = resolve(baseDir, file);
		try {
			readFileSync(sshKeyFile);
		} catch (error) {
			return v.fail("sandbox.docker_ssh_key_file", `cannot read the file: ${(error as Error).message}`);
		}
	}
	return { url, certDir, sshKeyFile };
}

function readable(path: string): boolean {
	try {
		readFileSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * The Sandbox environments. The old `sandbox.image` key defines the environment `default`, which always exists: from
 * `sandbox.image`, from `environments.default`, or with the default image and nothing else.
 */
function readEnvironments(
	v: Validator,
	sandbox: Raw,
	secrets: ReadonlyMap<string, string>,
	backend: SandboxBackendName,
): Map<string, SandboxEnvironment> {
	const result = new Map<string, SandboxEnvironment>();
	// The keys are the environment names, which have no fixed list: each name is checked below.
	const all = sandbox.environments === undefined ? {} : (v.mapping("sandbox.environments", sandbox.environments) ?? {});
	if (sandbox.image !== undefined && all[DEFAULT_SANDBOX_ENVIRONMENT] !== undefined) {
		v.fail("sandbox.image", `set sandbox.image or sandbox.environments.${DEFAULT_SANDBOX_ENVIRONMENT}, not both`);
	}
	if (sandbox.image !== undefined) refuseUnread(v, "sandbox.image", "image", backend);
	const image = v.string("sandbox.image", sandbox.image ?? DEFAULT_SANDBOX_IMAGE) ?? DEFAULT_SANDBOX_IMAGE;
	result.set(DEFAULT_SANDBOX_ENVIRONMENT, {
		name: DEFAULT_SANDBOX_ENVIRONMENT,
		image,
		template: DEFAULT_E2B_TEMPLATE,
		setup: undefined,
		env: {},
		network: "on",
	});
	for (const [name, value] of Object.entries(all)) {
		const path = join("sandbox.environments", name);
		if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
			v.fail(path, "the name must use lower-case letters, digits, - and _");
			continue;
		}
		const entry = v.object(path, value ?? {}, ["image", "template", "setup", "env", "network"]);
		if (!entry) continue;
		// Each backend reads its own key, so a key of the other backend would have no effect.
		for (const key of ["image", "template"] as const) {
			if (entry[key] !== undefined) refuseUnread(v, join(path, key), key, backend);
		}
		result.set(name, {
			name,
			image: v.string(join(path, "image"), entry.image ?? DEFAULT_SANDBOX_IMAGE) ?? DEFAULT_SANDBOX_IMAGE,
			template: v.string(join(path, "template"), entry.template ?? DEFAULT_E2B_TEMPLATE) ?? DEFAULT_E2B_TEMPLATE,
			setup: v.optionalString(join(path, "setup"), entry.setup),
			env: readEnvironmentVariables(v, join(path, "env"), entry.env, secrets),
			network: readNetwork(v, join(path, "network"), entry.network),
		});
	}
	return result;
}

/** The backend that reads each key of a Sandbox environment that says where the Sandbox starts from. */
const STARTS_FROM_KEYS = { image: "docker", template: "e2b" } as const;

/** What a Sandbox environment says on each backend in place of the keys of another backend. */
interface BackendKeys {
	/** The keys of `STARTS_FROM_KEYS` that the backend reads. `serve` and `check-config` refuse the others. */
	readonly reads: readonly (keyof typeof STARTS_FROM_KEYS)[];
	/** What stands in for an image on the backend: the end of the refusal of a key that it does not read. */
	readonly startsFrom: string;
	/** What `check-config` shows as the start of a Sandbox environment. */
	readonly shows: (environment: SandboxEnvironment) => string;
	/** What sets the size of a Sandbox in place of `sandbox.memory` and `sandbox.cpus`; `undefined` when the backend reads them. */
	readonly sizedBy: string | undefined;
}

const DOCKER_KEYS: BackendKeys = {
	reads: ["image"],
	startsFrom: "on the docker backend a Sandbox environment names an image",
	shows: (e) => `image ${e.image}`,
	sizedBy: undefined,
};

const BACKEND_KEYS: Readonly<Record<SandboxBackendName, BackendKeys>> = {
	docker: DOCKER_KEYS,
	// The local backend takes the keys of the docker backend, so one Instance config works on both.
	local: DOCKER_KEYS,
	e2b: {
		reads: ["template"],
		startsFrom: "on the e2b backend a Sandbox environment names a template",
		shows: (e) => `template ${e.template}`,
		sizedBy: "the E2B template sets it",
	},
	sprites: {
		reads: [],
		startsFrom: "on the sprites backend a Sandbox environment has no image, and its setup script prepares the Sprite",
		shows: () => "base Sprite",
		sizedBy: "Fly sets the size of the Sprite",
	},
	remote: {
		reads: [],
		startsFrom: "on the remote backend a Sandbox environment has no image, and its setup script prepares the Sandbox",
		shows: () => "base Sandbox of the service",
		sizedBy: "the Sandbox service sets the size of the Sandbox",
	},
};

/** Refuse `key` at `path` when `backend` does not read it, because it would have no effect. */
function refuseUnread(v: Validator, path: string, key: keyof typeof STARTS_FROM_KEYS, backend: SandboxBackendName): void {
	const keys = BACKEND_KEYS[backend];
	if (!keys.reads.includes(key)) v.fail(path, `applies only to the ${STARTS_FROM_KEYS[key]} backend; ${keys.startsFrom}`);
}

/** What a Sandbox environment starts from on `backend`, as `check-config` shows it: an image, a template or a base Sprite. */
export function environmentStart(backend: SandboxBackendName, environment: SandboxEnvironment): string {
	return BACKEND_KEYS[backend].shows(environment);
}

/** The Instance's own secrets never enter a Sandbox (ADR 0003, ADR 0005), so a name in `secrets` is refused. */
function readEnvironmentVariables(v: Validator, path: string, raw: unknown, secrets: ReadonlyMap<string, string>): Record<string, string> {
	const result: Record<string, string> = {};
	if (raw === undefined) return result;
	if (!Array.isArray(raw)) {
		v.fail(path, "must be a list of environment variable names");
		return result;
	}
	raw.forEach((value, index) => {
		const name = v.string(join(path, index), value);
		if (name === undefined) return;
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
			v.fail(join(path, index), "must be an environment variable name");
			return;
		}
		const what = secrets.get(name);
		if (what !== undefined) {
			v.fail(join(path, index), `${name} holds ${what}; an Instance secret never enters a Sandbox`);
			return;
		}
		const secret = v.secret(join(path, index), name);
		if (secret) result[name] = secret.value;
	});
	return result;
}

/** The network of a Sandbox environment: `on` (the default) or `off`. */
function readNetwork(v: Validator, path: string, raw: unknown): SandboxNetwork {
	return readOnOff(v, path, raw) ? "on" : "off";
}

/**
 * The environment variables that hold the Instance's own secrets, with what each one holds: the GitHub App keys, the
 * Instance token of the GitHub token broker, the dashboard client secret, the dashboard proxy secret, the sign-in key,
 * the API key of each Credential, the Docker daemon settings, the E2B API key, the Sprites token and the remote Sandbox
 * token. No Sandbox environment may name them.
 */
function instanceSecretNames(top: Raw, credentials: ReadonlyMap<string, Credential>, signIns: SignInSettings): Map<string, string> {
	const names = new Map<string, string>();
	const add = (name: unknown, what: string) => {
		if (typeof name === "string" && name !== "" && !names.has(name)) names.set(name, what);
	};
	const github = (isRaw(top.github) ? top.github : {}) as Raw;
	add(github.private_key_env, "the GitHub App private key");
	add(github.webhook_secret_env, "the webhook secret");
	if (isRaw(github.token_broker)) add(github.token_broker.token_env, "the Instance token of the GitHub token broker");
	// The names that the docs and the example environment file use, also when the Instance config reads key files.
	add("GITHUB_APP_PRIVATE_KEY", "the GitHub App private key");
	add("GITHUB_WEBHOOK_SECRET", "the webhook secret");
	add(signIns.keyEnv, "the sign-in key");
	if (isRaw(top.dashboard)) {
		add(top.dashboard.client_secret_env, "the dashboard client secret");
		add(top.dashboard.proxy_secret_env, "the dashboard proxy secret");
	}
	for (const credential of credentials.values()) {
		if (credential.type === "api_key") add(credential.env, `the API key of Credential ${credential.name}`);
	}
	// The docker backend gives these to its own docker commands; a remote Docker host makes them reach the TLS files.
	for (const name of DOCKER_SETTING_NAMES) add(name, "the Docker daemon settings of the Instance");
	// The E2B API key can start more Sandboxes, so it stays out of each Sandbox on each backend (ADR 0006).
	const sandbox = isRaw(top.sandbox) ? top.sandbox : {};
	const e2b = isRaw(sandbox.e2b) ? sandbox.e2b : {};
	add(e2b.api_key_env ?? DEFAULT_E2B_API_KEY_ENV, "the E2B API key");
	// The Sprites token can start more Sprites on the Fly account, so it also stays out of each Sandbox (ADR 0007).
	const sprites = isRaw(sandbox.sprites) ? sandbox.sprites : {};
	add(sprites.token_env ?? DEFAULT_SPRITES_TOKEN_ENV, "the Sprites token");
	// The token of the Sandbox service can start and read every Sandbox of the Instance, so it stays out of each one.
	const remote = isRaw(sandbox.remote) ? sandbox.remote : {};
	add(remote.token_env ?? DEFAULT_REMOTE_SANDBOX_TOKEN_ENV, "the remote Sandbox token");
	return names;
}

function readServer(v: Validator, raw: unknown): InstanceConfig["server"] {
	const server = v.object("server", raw, ["host", "port"]) ?? {};
	return {
		host: v.string("server.host", server.host ?? DEFAULT_SERVER_HOST) ?? DEFAULT_SERVER_HOST,
		port: v.integer("server.port", server.port ?? DEFAULT_SERVER_PORT, 0, 65535) ?? DEFAULT_SERVER_PORT,
	};
}

function readReview(v: Validator, raw: unknown): InstanceConfig["review"] {
	const review = v.object("review", raw, ["level"]) ?? {};
	return { level: v.oneOf("review.level", review.level ?? "standard", REVIEW_LEVELS) ?? "standard" };
}

function readGitHub(v: Validator, raw: unknown, baseDir: string): GitHubSettings | undefined {
	if (raw === undefined) return v.fail("github", "is required");
	const gh = v.object("github", raw, [
		"app_id",
		"private_key_env",
		"private_key_file",
		"webhook_secret_env",
		"webhook_secret_file",
		"base_url",
		"token_broker",
	]);
	if (!gh) return undefined;
	if (gh.token_broker !== undefined) return readBrokeredGitHub(v, gh, baseDir);
	const appId =
		typeof gh.app_id === "number" && Number.isInteger(gh.app_id) ? String(gh.app_id) : v.string("github.app_id", gh.app_id);
	const privateKey = v.secretOf("github", gh, "private_key", baseDir);
	const webhookSecret = v.secretOf("github", gh, "webhook_secret", baseDir)?.trim();
	const baseUrl = v.optionalString("github.base_url", gh.base_url);
	if (!appId || !privateKey || !webhookSecret) return undefined;
	return { appId, privateKey, webhookSecret, baseUrl };
}

/** The `github` section with a token broker: it gives installation tokens, so the section sets no App key. */
function readBrokeredGitHub(v: Validator, gh: Raw, baseDir: string): GitHubSettings | undefined {
	for (const key of ["app_id", "private_key_env", "private_key_file"]) {
		if (gh[key] !== undefined) v.fail(join("github", key), "must not be set with github.token_broker: the broker holds the GitHub App");
	}
	const webhookSecret = v.secretOf("github", gh, "webhook_secret", baseDir)?.trim();
	const baseUrl = v.optionalString("github.base_url", gh.base_url);
	const broker = v.object("github.token_broker", gh.token_broker, ["url", "token_env"]);
	if (!broker) return undefined;
	const url = readUrl(v, "github.token_broker.url", broker.url, "is required: the base URL of the token broker");
	const token = v.secret("github.token_broker.token_env", broker.token_env);
	if (!url || !token || !webhookSecret) return undefined;
	return { tokenBroker: { url, tokenEnv: token.env, token: token.value }, webhookSecret, baseUrl };
}

function readCredentials(v: Validator, raw: unknown): Map<string, Credential> {
	const result = new Map<string, Credential>();
	const all = v.object("credentials", raw, Object.keys(raw ?? {}));
	for (const [name, value] of Object.entries(all ?? {})) {
		const path = join("credentials", name);
		const type = v.oneOf(join(path, "type"), (value as Raw | null)?.type, ["api_key", "subscription"] as const);
		if (type === "subscription") {
			const entry = v.object(path, value, ["type", "provider"]);
			const provider = entry && v.string(join(path, "provider"), entry.provider);
			if (provider) result.set(name, { name, type, provider });
			continue;
		}
		const entry = v.object(path, value, ["type", "env"]);
		if (!entry) continue;
		const secret = v.secret(join(path, "env"), entry.env);
		if (type && secret) result.set(name, { name, type, env: secret.env, key: secret.value });
	}
	return result;
}

function readSignIns(
	v: Validator,
	raw: unknown,
	dataDir: string,
	credentials: ReadonlyMap<string, Credential>,
	personal: boolean,
): SignInSettings {
	const keyEnv = v.string("sign_in_key_env", raw ?? DEFAULT_SIGN_IN_KEY_ENV) ?? DEFAULT_SIGN_IN_KEY_ENV;
	const key = v.env[keyEnv] || undefined;
	if (key === undefined && [...credentials.values()].some((c) => c.type === "subscription")) {
		v.fail("sign_in_key_env", `the environment variable ${keyEnv} is not set; it holds the key of the Subscription sign-ins`);
	} else if (key === undefined && personal) {
		v.fail("sign_in_key_env", `the environment variable ${keyEnv} is not set; it holds the key of the Personal sign-ins`);
	}
	return { file: joinPath(dataDir, "sign-ins.enc"), keyEnv, key };
}

function readProviders(v: Validator, raw: unknown): Map<string, CustomProvider> {
	const result = new Map<string, CustomProvider>();
	const all = v.object("providers", raw, Object.keys(raw ?? {}));
	for (const [name, value] of Object.entries(all ?? {})) {
		const path = join("providers", name);
		const entry = v.object(path, value, ["base_url", "api", "context_window", "max_tokens", "prices_from"]);
		if (!entry) continue;
		const baseUrl = v.string(join(path, "base_url"), entry.base_url);
		if (baseUrl !== undefined && !URL.canParse(baseUrl)) v.fail(join(path, "base_url"), "must be a URL");
		const api = v.oneOf(join(path, "api"), entry.api ?? "openai-completions", PROVIDER_APIS);
		const contextWindow = v.integer(join(path, "context_window"), entry.context_window ?? 128_000, 1);
		const maxTokens = v.integer(join(path, "max_tokens"), entry.max_tokens ?? 8_192, 1);
		const pricesFrom = entry.prices_from === undefined ? undefined : v.string(join(path, "prices_from"), entry.prices_from);
		if (baseUrl && api && contextWindow && maxTokens) result.set(name, { name, baseUrl, api, contextWindow, maxTokens, pricesFrom });
	}
	return result;
}

function readModelRoles(
	v: Validator,
	raw: unknown,
	credentials: ReadonlyMap<string, Credential>,
	providers: ReadonlyMap<string, CustomProvider>,
	instanceNeverPays: boolean,
): Map<ModelRoleName, ModelRole> {
	const result = new Map<ModelRoleName, ModelRole>();
	if (raw === undefined) {
		v.fail("model_roles", "is required, with at least the lens role");
		return result;
	}
	const all = v.object("model_roles", raw, MODEL_ROLE_NAMES);
	if (!all) return result;
	if (all.lens === undefined) v.fail("model_roles.lens", "is required");
	const credentialOfProvider = new Map<string, string>();
	for (const name of MODEL_ROLE_NAMES) {
		if (all[name] === undefined) continue;
		const path = join("model_roles", name);
		const entry = v.object(path, all[name], ["provider", "model", "credential", "thinking", "personal"]);
		if (!entry) continue;
		const provider = v.string(join(path, "provider"), entry.provider);
		const model = v.string(join(path, "model"), entry.model);
		const credential = v.optionalString(join(path, "credential"), entry.credential);
		const thinking = entry.thinking === undefined ? undefined : v.oneOf(join(path, "thinking"), entry.thinking, THINKING_LEVELS);
		if (credential !== undefined && !credentials.has(credential)) {
			v.fail(join(path, "credential"), `names no credential (defined: ${[...credentials.keys()].join(", ") || "none"})`);
		}
		const subscription = credential === undefined ? undefined : credentials.get(credential);
		if (provider && subscription?.type === "subscription" && subscription.provider !== provider) {
			v.fail(join(path, "credential"), `is a Subscription sign-in for provider ${subscription.provider}, not ${provider}`);
		}
		// With `fallback: none` or `payer`, the Instance Credential pays for nothing, so a built-in provider needs none.
		if (provider && credential === undefined && !providers.has(provider) && !instanceNeverPays) {
			v.fail(join(path, "credential"), "is required for a built-in provider");
		}
		if (provider && credential) {
			const other = credentialOfProvider.get(provider);
			if (other !== undefined && other !== credential) {
				v.fail(join(path, "credential"), `provider ${provider} already uses credential ${other}; one credential per provider`);
			}
			credentialOfProvider.set(provider, credential);
		}
		const personal = readPersonalModels(v, join(path, "personal"), entry.personal);
		if (provider && model) result.set(name, { name, provider, model, credential, thinking, personal });
	}
	return result;
}

/** A `personal` map of a Model role: provider ID to model ID. The Models module checks that both exist. */
function readPersonalModels(v: Validator, path: string, raw: unknown): Map<string, string> {
	const result = new Map<string, string>();
	if (raw === undefined) return result;
	const all = v.object(path, raw, Object.keys(raw ?? {}));
	for (const [provider, model] of Object.entries(all ?? {})) {
		const id = v.string(join(path, provider), model);
		if (id !== undefined) result.set(provider, id);
	}
	return result;
}

function readRepos(v: Validator, raw: unknown): string[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		v.fail("repos", "must be a list of owner/name");
		return [];
	}
	const repos: string[] = [];
	raw.forEach((value, index) => {
		const repo = v.string(join("repos", index), value);
		if (repo === undefined) return;
		if (!/^[\w.-]+\/([\w.-]+|\*)$/.test(repo)) v.fail(join("repos", index), "must look like owner/name or owner/*");
		else repos.push(repo.toLowerCase());
	});
	return repos;
}

/**
 * `on` (the default, true) or `off` (false). A YAML 1.1 reader turns those words into booleans, so true and false
 * work too.
 */
function readOnOff(v: Validator, path: string, raw: unknown): boolean {
	if (raw === undefined || raw === true) return true;
	if (raw === false) return false;
	return (v.oneOf(path, raw, ["on", "off"]) ?? "on") === "on";
}

/**
 * The Default Repo config, checked with the rules of a Repo config file and `options`, what the Instance config adds
 * to them.
 */
function readRepoDefaults(v: Validator, raw: unknown, options: RepoConfigOptions): RepoConfig | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return v.fail("repo_defaults", "must be a mapping");
	const result = readRepoConfig(raw, options);
	if (result.ok) return result.config;
	for (const error of result.errors) v.fail("repo_defaults", error);
	return undefined;
}

/**
 * The Default Policy, checked with the rules and limits of a Policy file. The Instance config holds no separate text of
 * it: Open Ship writes `default_policy` as YAML, and Approvals reads that text as a Policy file. So the check reads the
 * same text, and the size limit of a Policy file applies to it, not to the lines of the Instance config.
 */
function readDefaultPolicy(v: Validator, raw: unknown): DefaultPolicy | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return v.fail("default_policy", "must be a mapping");
	const file = defaultPolicyFile(stringify(raw));
	const result = parsePolicy(file.text);
	if (result.ok) return { ...file, mode: result.policy.mode };
	for (const error of result.errors) v.fail("default_policy", error);
	return undefined;
}

/**
 * What the Sandbox settings add to the rules of every Repo config: with `sandbox.repo_environments: true`, a Repo config
 * can set `steward.sandbox` and name the Sandbox secrets of `sandbox.repo_secrets`.
 */
export function repoConfigOptions(sandbox: Pick<SandboxSettings, "repoEnvironments" | "repoSecrets">): RepoConfigOptions {
	return sandbox.repoEnvironments ? { repoEnvironments: { secrets: Object.keys(sandbox.repoSecrets) } } : {};
}

/**
 * The rules of `repoConfigOptions`, and `steward.environment` must name a Sandbox environment of the Instance config.
 * The Repo config check and `repo_defaults` use them. A round loads the Repo config without the names, and reports an
 * unknown name itself.
 */
export function repoConfigCheckOptions(sandbox: Pick<SandboxSettings, "environments" | "repoEnvironments" | "repoSecrets">): RepoConfigOptions {
	return { ...repoConfigOptions(sandbox), environments: [...sandbox.environments.keys()] };
}

/**
 * Whether `repos` connects the Repo `fullName` (`owner/name`): the list names it, or names `owner/*`, which connects
 * every Repo of that organization where the GitHub App is installed.
 */
export function connectsRepo(repos: readonly string[], fullName: string): boolean {
	const full = fullName.toLowerCase();
	const owner = full.split("/", 1)[0];
	return repos.includes(full) || repos.includes(`${owner}/*`);
}

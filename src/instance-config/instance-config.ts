// The Instance config module loads and validates the Instance config file. Secrets never live in the file:
// it names the environment variables that hold them, and this module reads those variables at load time.
import { readFile, stat } from "node:fs/promises";
import { dirname, join as joinPath, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { defaultPolicyFile, parsePolicy, type PolicyFile, type PolicyMode } from "../approvals/policy.ts";
import { type RepoConfigOptions, readRepoConfig, type RepoConfig, REVIEW_LEVELS, type ReviewLevel } from "../repo-config/repo-config.ts";
import { SANDBOX_BACKEND_DEFINITIONS } from "../sandbox/backends.ts";
import type { DockerSettings } from "../sandbox/docker.ts";
import type { E2bSettings } from "../sandbox/e2b.ts";
import type { RemoteSandboxSettings } from "../sandbox/remote.ts";
import type { AnySandboxBackendDefinition } from "../sandbox/sandbox-parts.ts";
import type { SpritesSettings } from "../sandbox/sprites.ts";
import { type Env, isRaw, join, type Raw, readOnOff, readUrl, Validator } from "./validator.ts";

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

export const SANDBOX_NETWORKS = ["on", "off"] as const;
export type SandboxNetwork = (typeof SANDBOX_NETWORKS)[number];

/**
 * A Sandbox environment: what a Sandbox starts with. Its variables carry secrets that the Operator names on purpose
 * (ADR 0005); model-written commands can read them and send them out.
 */
export interface SandboxEnvironment {
	readonly name: string;
	/**
	 * What the Sandbox starts from, as the backend reads it: the Docker image on `docker` (the `local` backend ignores
	 * it), the E2B template ID on `e2b`. It needs git. `undefined` on a backend that reads none.
	 */
	readonly from?: string;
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
 * Where Steward sessions run commands: the settings that every Sandbox backend shares, and the settings of the chosen
 * backend. `local` is for development and tests only: it does not isolate anything, so the Instance config must set
 * `allow_unsafe_local: true` to use it.
 */
export type SandboxSettings = SharedSandboxSettings & SandboxBackendSettings;

/** The settings that every Sandbox backend shares. */
export interface SharedSandboxSettings {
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
}

/** The settings of each Sandbox backend, by backend. The definition of the backend reads them (sandbox/backends.ts). */
export interface SandboxBackendSettingsByName {
	readonly docker: { readonly backend: "docker"; readonly docker: DockerSettings };
	readonly local: { readonly backend: "local" };
	readonly e2b: { readonly backend: "e2b"; readonly e2b: E2bSettings };
	readonly sprites: { readonly backend: "sprites"; readonly sprites: SpritesSettings };
	readonly remote: { readonly backend: "remote"; readonly remote: RemoteSandboxSettings };
}

export type SandboxBackendName = keyof SandboxBackendSettingsByName;

/** The settings of one Sandbox backend, with its name in `backend`. */
export type SandboxBackendSettings = SandboxBackendSettingsByName[SandboxBackendName];

/** The Sandbox settings on the backend `B`. */
export type SandboxSettingsOf<B extends SandboxBackendName> = SharedSandboxSettings & SandboxBackendSettingsByName[B];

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
	/** A page of the Operator's own about this Instance: the organization in the top bar links to it. */
	readonly homeUrl?: string;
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

export type { Env };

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
 * no `github.app_id`, the GitHub App that setup wrote to the data folder fills the `github` keys (`savedGitHubApp`), or
 * else `storedApp`: the GitHub App that the setup page keeps in the Instance aggregate.
 */
export async function loadInstanceConfig(path: string, env: Env, options: { readonly storedApp?: StoredGitHubApp } = {}): Promise<InstanceConfig> {
	let text: string;
	let source: { source: string; baseDir: string };
	if (configFromEnv(env)) {
		text = env[CONFIG_YAML_ENV]!;
		source = { source: CONFIG_YAML_ENV, baseDir: process.cwd() };
	} else {
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			throw new InstanceConfigError(path, [`cannot read the file: ${(error as Error).message}`]);
		}
		source = { source: path, baseDir: dirname(resolve(path)) };
	}
	let raw: unknown;
	try {
		raw = parse(text);
	} catch {
		// parseInstanceConfig reports the YAML error.
	}
	const savedApp = await savedGitHubApp(raw, source.baseDir);
	if (savedApp !== undefined || options.storedApp === undefined || !needsGitHubApp(raw)) {
		return parseInstanceConfig(text, env, { ...source, savedApp });
	}
	const stored = options.storedApp;
	// The keys reach the parser as variables with names that no Instance config uses, as a key from `private_key_env` does.
	const keys: Env = {
		[STORED_APP_ENV.privateKey]: stored.privateKey,
		[STORED_APP_ENV.webhookSecret]: stored.webhookSecret,
		...(stored.clientSecret !== undefined && { [STORED_APP_ENV.clientSecret]: stored.clientSecret }),
	};
	return parseInstanceConfig(text, { ...env, ...keys }, {
		...source,
		savedApp: {
			folder: STORED_APP_SOURCE,
			appId: stored.appId,
			privateKeyEnv: STORED_APP_ENV.privateKey,
			webhookSecretEnv: STORED_APP_ENV.webhookSecret,
			clientId: stored.clientId,
			clientSecretEnv: stored.clientSecret === undefined ? undefined : STORED_APP_ENV.clientSecret,
		},
	});
}

/** A GitHub App that the setup page keeps in the Instance aggregate, with its keys opened with the sign-in key. */
export interface StoredGitHubApp {
	readonly appId: number;
	readonly privateKey: string;
	readonly webhookSecret: string;
	/** The OAuth client ID and secret of the app, for the dashboard sign-in. */
	readonly clientId?: string;
	readonly clientSecret?: string;
}

/** Where the Instance config says a GitHub App from the Instance aggregate comes from. */
export const STORED_APP_SOURCE = "the Instance aggregate";

/** The variables that carry the keys of a stored GitHub App to the parser. No Instance config names them. */
const STORED_APP_ENV = {
	privateKey: "OPEN_SHIP_STORED_GITHUB_APP_PRIVATE_KEY",
	webhookSecret: "OPEN_SHIP_STORED_GITHUB_APP_WEBHOOK_SECRET",
	clientSecret: "OPEN_SHIP_STORED_GITHUB_APP_CLIENT_SECRET",
} as const;

/** Whether the raw Instance config needs a GitHub App from elsewhere: it sets no `github.app_id` and no token broker. */
export function needsGitHubApp(raw: unknown): boolean {
	const top = raw ?? {};
	if (!isRaw(top)) return false;
	return !(isRaw(top.github) && (top.github.app_id !== undefined || top.github.token_broker !== undefined));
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

/** A GitHub App whose keys the parser reads from variables: one that the setup page keeps in the Instance aggregate. */
export interface GitHubAppInVariables {
	/** Where the app comes from, for messages. */
	readonly folder: string;
	readonly appId: number;
	readonly privateKeyEnv: string;
	readonly webhookSecretEnv: string;
	readonly clientId: string | undefined;
	readonly clientSecretEnv: string | undefined;
}

/**
 * The raw Instance config with the values of `app` in each `github` and `dashboard` key that it does not set. A secret
 * counts as set when the config sets its `_env` or its `_file` key.
 */
function withSavedApp(top: Raw, app: SavedGitHubApp | GitHubAppInVariables | undefined): Raw {
	if (!app) return top;
	const unset = (raw: Raw, key: string) => raw[`${key}_env`] === undefined && raw[`${key}_file`] === undefined;
	const github = top.github ?? {};
	if (!isRaw(github)) return top;
	const inFiles = "privateKeyFile" in app;
	const clientSecret = inFiles
		? app.clientSecretFile && { client_secret_file: app.clientSecretFile }
		: app.clientSecretEnv && { client_secret_env: app.clientSecretEnv };
	const result: Raw = {
		...top,
		github: {
			app_id: app.appId,
			...(unset(github, "private_key") && (inFiles ? { private_key_file: app.privateKeyFile } : { private_key_env: app.privateKeyEnv })),
			...(unset(github, "webhook_secret") && (inFiles ? { webhook_secret_file: app.webhookSecretFile } : { webhook_secret_env: app.webhookSecretEnv })),
			...github,
		},
	};
	// With proxy sign-in the dashboard uses no OAuth client of the app.
	if (isRaw(top.dashboard) && top.dashboard.sign_in !== "proxy") {
		const dashboard = top.dashboard;
		result.dashboard = {
			...(app.clientId !== undefined && { client_id: app.clientId }),
			...(clientSecret && unset(dashboard, "client_secret") && clientSecret),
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
	options: { source?: string; baseDir?: string; savedApp?: SavedGitHubApp | GitHubAppInVariables } = {},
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

function readConfig(v: Validator, raw: unknown, baseDir: string, savedApp: SavedGitHubApp | GitHubAppInVariables | undefined): InstanceConfig | undefined {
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
	const repoDefaults = readRepoDefaults(v, top.repo_defaults, repoConfigCheckOptions(sandbox.shared));
	const defaultPolicy = readDefaultPolicy(v, top.default_policy);
	const spendLimit = readSpendLimit(v, top.spend_limit);
	const dashboard = readDashboard(v, top.dashboard, baseDir);
	if (personalSignIns && top.dashboard === undefined) {
		v.fail("personal_sign_ins", "needs the dashboard block: Members connect their Personal sign-ins on the dashboard");
	}
	if (!github || !sandbox.settings) return undefined;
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
		sandbox: sandbox.settings,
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
		"home_url",
	]);
	if (!dashboard) return undefined;
	const kind = v.oneOf("dashboard.sign_in", dashboard.sign_in ?? "github", DASHBOARD_SIGN_INS);
	const publicUrl = readUrl(v, "dashboard.public_url", dashboard.public_url);
	const homeUrl = readUrl(v, "dashboard.home_url", dashboard.home_url);
	const links = { publicUrl, ...(homeUrl !== undefined && { homeUrl }) };
	if (kind === "proxy") {
		for (const key of ["organization", "client_id", "client_secret_env", "client_secret_file"]) {
			if (dashboard[key] !== undefined) v.fail(`dashboard.${key}`, "is not used with sign_in: proxy, because the proxy checks who may sign in");
		}
		const secret = v.secret("dashboard.proxy_secret_env", dashboard.proxy_secret_env)?.value;
		return secret === undefined ? undefined : { signIn: { kind: "proxy", secret }, ...links };
	}
	if (dashboard.proxy_secret_env !== undefined) v.fail("dashboard.proxy_secret_env", "is used only with sign_in: proxy");
	const organization = v.string("dashboard.organization", dashboard.organization);
	const clientId = v.string("dashboard.client_id", dashboard.client_id);
	const clientSecret = v.secretOf("dashboard", dashboard, "client_secret", baseDir)?.trim();
	if (!kind || !organization || !clientId || !clientSecret) return undefined;
	return { signIn: { kind: "github", organization, clientId, clientSecret }, ...links };
}

function readSpendLimit(v: Validator, raw: unknown): number | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
		return v.fail("spend_limit", "must be a number of US dollars, 0 or more");
	}
	return raw;
}

const DEFINITIONS: readonly AnySandboxBackendDefinition[] = Object.values(SANDBOX_BACKEND_DEFINITIONS);

/**
 * The keys of `sandbox`: the keys that every backend shares, and the keys that the definition of each backend owns. The
 * order is the order of the error text for an unknown key from before the backend definitions: the keys that a backend
 * accepts from another backend come after `allow_unsafe_local`.
 */
const SANDBOX_KEYS = [
	...new Set([
		"backend",
		"allow_unsafe_local",
		...DEFINITIONS.flatMap((d) => d.acceptedKeys),
		"environments",
		"default_environment",
		"repo_environments",
		"repo_secrets",
		...DEFINITIONS.flatMap((d) => d.ownedKeys),
	]),
];

/**
 * The Sandbox settings: the shared keys, then the keys of the chosen backend, which its definition reads. `settings` is
 * `undefined` when the definition refused its keys. `secrets`: the variables that hold the Instance's own secrets, which
 * no Sandbox environment may name.
 */
function readSandbox(
	v: Validator,
	raw: unknown,
	secrets: ReadonlyMap<string, string>,
	baseDir: string,
): { shared: SharedSandboxSettings; settings: SandboxSettings | undefined } {
	const sandbox = v.object("sandbox", raw, SANDBOX_KEYS) ?? {};
	const names = DEFINITIONS.map((d) => d.name);
	const backend = v.oneOf("sandbox.backend", sandbox.backend ?? "docker", names) ?? "docker";
	const definition: AnySandboxBackendDefinition = SANDBOX_BACKEND_DEFINITIONS[backend];
	if (sandbox.allow_unsafe_local !== undefined && typeof sandbox.allow_unsafe_local !== "boolean") {
		v.fail("sandbox.allow_unsafe_local", "must be true or false");
	}
	// A key that only another backend reads would have no effect, unless the chosen backend accepts it.
	for (const other of DEFINITIONS) {
		if (other === definition) continue;
		for (const key of other.ownedKeys) {
			if (sandbox[key] === undefined || definition.acceptedKeys.includes(key)) continue;
			const end = other.refusal(key, definition);
			v.fail(`sandbox.${key}`, `applies only to the ${other.name} backend${end === undefined ? "" : `; ${end}`}`);
		}
	}
	const backendSettings = definition.read(v, sandbox, baseDir);
	const environments = readEnvironments(v, sandbox, secrets, definition);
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
	const shared = { environments, defaultEnvironment, repoEnvironments: repoEnvironments === true, repoSecrets };
	return { shared, settings: backendSettings && { ...shared, ...backendSettings } };
}

/**
 * The Sandbox environments. The old `sandbox.image` key defines the environment `default`, which always exists: from
 * `sandbox.image`, from `environments.default`, or with the default of the backend and nothing else. `from` of each
 * environment comes from the key that the backend reads, or from its default.
 */
function readEnvironments(
	v: Validator,
	sandbox: Raw,
	secrets: ReadonlyMap<string, string>,
	definition: AnySandboxBackendDefinition,
): Map<string, SandboxEnvironment> {
	const result = new Map<string, SandboxEnvironment>();
	const { key, default: fallback } = definition.startsFrom;
	// The keys are the environment names, which have no fixed list: each name is checked below.
	const all = sandbox.environments === undefined ? {} : (v.mapping("sandbox.environments", sandbox.environments) ?? {});
	for (const top of TOP_START_KEYS) {
		if (sandbox[top] !== undefined && all[DEFAULT_SANDBOX_ENVIRONMENT] !== undefined) {
			v.fail(`sandbox.${top}`, `set sandbox.${top} or sandbox.environments.${DEFAULT_SANDBOX_ENVIRONMENT}, not both`);
		}
	}
	const from = (path: string, value: unknown) => (key === undefined ? undefined : (v.string(path, value ?? fallback) ?? fallback));
	// The loop over the owned keys in readSandbox refuses a top key of another backend.
	const top = TOP_START_KEYS.find((k) => k === key);
	result.set(DEFAULT_SANDBOX_ENVIRONMENT, {
		name: DEFAULT_SANDBOX_ENVIRONMENT,
		from: top === undefined ? from("sandbox", undefined) : from(join("sandbox", top), sandbox[top]),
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
		const entry = v.object(path, value ?? {}, [...START_KEYS, "setup", "env", "network"]);
		if (!entry) continue;
		// Each backend reads its own key, so a key of another backend would have no effect.
		for (const other of START_KEYS) {
			if (other !== key && entry[other] !== undefined) refuseUnread(v, join(path, other), other, definition);
		}
		result.set(name, {
			name,
			from: key === undefined ? undefined : from(join(path, key), entry[key]),
			setup: v.optionalString(join(path, "setup"), entry.setup),
			env: readEnvironmentVariables(v, join(path, "env"), entry.env, secrets),
			network: readNetwork(v, join(path, "network"), entry.network),
		});
	}
	return result;
}

/** The keys of a Sandbox environment that say what a Sandbox starts from, one for each backend that reads one. */
const START_KEYS = [...new Set(DEFINITIONS.flatMap((d) => (d.startsFrom.key === undefined ? [] : [d.startsFrom.key])))];

/**
 * The start-from keys that a backend also owns at the top of `sandbox`, for the default environment: `sandbox.image`,
 * which is older than the Sandbox environments.
 */
const TOP_START_KEYS = START_KEYS.filter((key) => DEFINITIONS.some((d) => d.ownedKeys.includes(key)));

/** Refuse the start-from `key` at `path`, which the backend of `definition` does not read, because it would have no effect. */
function refuseUnread(v: Validator, path: string, key: string, definition: AnySandboxBackendDefinition): void {
	if (definition.startsFrom.key === key) return;
	const reader = DEFINITIONS.find((d) => d.startsFrom.key === key)?.name;
	v.fail(path, `applies only to the ${reader} backend; ${definition.startsFrom.refusal}`);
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
 * the API key of each Credential, and the secrets and daemon settings of each Sandbox backend. No Sandbox environment may
 * name them.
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
	// The secrets of every backend, whatever the chosen backend: a key of one can start more Sandboxes on its platform.
	const sandbox = isRaw(top.sandbox) ? top.sandbox : {};
	for (const definition of DEFINITIONS) {
		for (const [name, what] of definition.secretNames(sandbox)) add(name, what);
	}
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

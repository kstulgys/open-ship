// The text that the Operator commands print: `check-config` and `personal-sign-ins`. The command line prints it, and
// tests read it through the TestInstance, so both see the same lines.
import {
	CONFIG_YAML_ENV,
	InstanceConfigError,
	type InstanceConfig,
	instanceNeverPays,
	mappedRole,
	type ModelRoleName,
} from "./instance-config/instance-config.ts";
import { createTokenBroker } from "./forge/token-broker.ts";
import { backendDefinition, SANDBOX_BACKEND_DEFINITIONS } from "./sandbox/backends.ts";
import { createSandboxBackend } from "./sandbox/sandbox.ts";
import { ForgeAccessError } from "./shared/errors.ts";
import {
	checkCredentials,
	type CreateModelsOptions,
	listPersonalSignIns,
	PersonalSignInsError,
	removePersonalSignIn,
} from "./models/models.ts";
import type { PersonalSignInStore } from "./models/personal-sign-ins.ts";

/** Where the Personal sign-ins of an Instance are, given the sign-in key. Default: the files of the data folder. */
export type SignInStoreOf = (secret: string) => PersonalSignInStore;

/** What a command prints, and its exit code. */
export interface CommandOutput {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

/** `skipSandbox`: leave the backend check out (`check-config --skip-sandbox`). */
export interface CheckConfigOptions extends CreateModelsOptions {
	readonly skipSandbox?: boolean;
}

/**
 * `check-config`: one test call for each Credential, then the Personal sign-in settings. It makes no call on a
 * Personal sign-in, and no call on a Credential with `fallback: none` or `payer`. Then the backend check: one Sandbox of the default
 * Sandbox environment runs `git --version`. Last, the warnings of the Sandbox backend, which `serve` logs at boot. Exit code 1 when a Credential or the backend check fails, or when the
 * Models module refuses the config. `configSource` is what `instanceConfigSource` gives: the config file, or
 * `OPEN_SHIP_CONFIG_YAML`.
 */
export async function checkConfigCommand(
	config: InstanceConfig,
	configSource: string,
	{ skipSandbox = false, ...options }: CheckConfigOptions = {},
): Promise<CommandOutput> {
	let report: Awaited<ReturnType<typeof checkCredentials>>;
	try {
		report = await checkCredentials(config, { ...options, source: configSource });
	} catch (error) {
		if (error instanceof InstanceConfigError) return { code: 1, stdout: "", stderr: `${error.message}\n` };
		throw error;
	}
	const lines = [
		configSource === CONFIG_YAML_ENV
			? `Instance config from the environment variable ${CONFIG_YAML_ENV} is valid. The config file is not read.`
			: `Instance config ${configSource} is valid.`,
		...(config.github.savedIn !== undefined ? [`GitHub App ${config.github.appId} from ${config.github.savedIn}, where setup wrote it`] : []),
	];
	const broker = await checkTokenBroker(config);
	if (broker) lines.push(broker.line);
	for (const check of report) {
		const name = `Credential ${check.credential} (${check.type})`;
		if (check.status === "unused") lines.push(`${name}: unused, no Model role names it`);
		else if (check.status === "not-tested") lines.push(`${name}: not tested, fallback: ${config.personalSignIns?.fallback}, so it pays for nothing`);
		else if (check.status === "working") lines.push(`${name} on ${check.model}: working`);
		else lines.push(`${name} on ${check.model}: failing: ${check.error}`);
	}
	lines.push(...agentRoleLines(config));
	lines.push(defaultPolicyLine(config));
	lines.push(...sandboxEnvironmentLines(config));
	lines.push(repoEnvironmentsLine(config));
	lines.push(sandboxSizeLine(config));
	lines.push(...personalSignInLines(config));
	const backend = skipSandbox ? { line: `${backendName(config)}: not checked (--skip-sandbox)`, ok: true } : await checkBackend(config);
	lines.push(backend.line);
	lines.push(...backendDefinition(config.sandbox.backend).warnings(config.sandbox, config.dataDir));
	const failed = report.some((c) => c.status === "failing") || !backend.ok || broker?.ok === false;
	return { code: failed ? 1 : 0, stdout: text(lines), stderr: "" };
}

/** Ask the GitHub token broker for the App slug, which needs a valid Instance token; `undefined` with no broker. */
async function checkTokenBroker(config: InstanceConfig): Promise<{ line: string; ok: boolean } | undefined> {
	const settings = config.github.tokenBroker;
	if (!settings) return undefined;
	const name = `GitHub token broker ${settings.url}`;
	try {
		const slug = await createTokenBroker(settings).appSlug();
		return { line: `${name}: working, app ${slug}`, ok: true };
	} catch (error) {
		const detail = error instanceof ForgeAccessError ? error.detail : (error as Error).message;
		return { line: `${name}: failing: ${detail}`, ok: false };
	}
}

/** The Model role that each Agent uses for each of its jobs, and the role a job falls back to when its own is not mapped. */
function agentRoleLines(config: InstanceConfig): string[] {
	const roles = new Set(config.modelRoles.keys());
	const uses = (role: ModelRoleName) => {
		const used = mappedRole(roles, role);
		return used === role ? `Model role ${role}` : `Model role ${used} (no ${role} role)`;
	};
	return [
		`Review Lenses use ${uses("lens")}`,
		`Review verification uses ${uses("verifier")}`,
		`Deep Review verification uses ${uses("deep_verifier")}`,
		`Steward uses ${uses("steward")}`,
		"Approvals Classifiers use the Model role that each Classifier names",
	];
}

/** Whether the Instance config gives a Default Policy, and its mode. */
function defaultPolicyLine(config: InstanceConfig): string {
	const name = "Default Policy (default_policy)";
	const policy = config.defaultPolicy;
	return policy
		? `${name}: set, mode ${policy.mode}. Each Repo with no .open-ship/approvals.yml and no .open-ship/approvals.yaml gets it.`
		: `${name}: not set. A Repo with no .open-ship/approvals.yml and no .open-ship/approvals.yaml gets no Approvals Check.`;
}

/** Each Sandbox environment, with the names of its variables. A value never appears. */
function sandboxEnvironmentLines(config: InstanceConfig): string[] {
	const { environments, defaultEnvironment } = config.sandbox;
	return [...environments.values()].map((e) => {
		const names = Object.keys(e.env);
		const variables = names.length === 0 ? "no variables" : `variables ${names.join(", ")}`;
		const setup = e.setup === undefined ? "no setup script" : "a setup script";
		const name = e.name === defaultEnvironment ? `${e.name} (the default)` : e.name;
		const from = backendDefinition(config.sandbox.backend).startsFrom.shows(e.from);
		return `Sandbox environment ${name}: ${from}, network ${e.network}, ${variables}, ${setup}`;
	});
}

/** Whether a Repo config can define the Sandbox environment of its Steward rounds, with the names of the Sandbox secrets. */
function repoEnvironmentsLine(config: InstanceConfig): string {
	const { repoEnvironments, repoSecrets } = config.sandbox;
	const name = "Sandbox environments of Repo configs (steward.sandbox)";
	if (!repoEnvironments) return `${name}: off`;
	const names = Object.keys(repoSecrets);
	return `${name}: on, image of the default environment, ${names.length === 0 ? "no Sandbox secrets" : `Sandbox secrets ${names.join(", ")}`}`;
}

/** Whether the Sandbox backend reads `steward.sandbox_size` of a Repo config. */
function sandboxSizeLine(config: InstanceConfig): string {
	const key = "Repo config key steward.sandbox_size";
	const { backend } = config.sandbox;
	const reads = backendDefinition(backend).readsSize;
	if (reads !== undefined) return `${key}: the ${backend} backend ${reads}`;
	const reader = Object.values(SANDBOX_BACKEND_DEFINITIONS).find((d) => d.readsSize !== undefined)?.name;
	return `${key}: only the ${reader} backend reads it; on the ${backend} backend it has no effect`;
}

function backendName(config: InstanceConfig): string {
	const { backend } = config.sandbox;
	const on = backendDefinition(backend).where(config.sandbox);
	return on ? `Sandbox backend ${backend} on ${on}` : `Sandbox backend ${backend}`;
}

/** Start one Sandbox of the default Sandbox environment, run `git --version` in it and remove it. */
async function checkBackend(config: InstanceConfig): Promise<{ line: string; ok: boolean }> {
	const { environments, defaultEnvironment } = config.sandbox;
	const name = `${backendName(config)}, environment ${defaultEnvironment}`;
	try {
		const environment = environments.get(defaultEnvironment);
		if (!environment) throw new Error(`no Sandbox environment named ${defaultEnvironment}`);
		const version = await createSandboxBackend(config.sandbox, config.dataDir).check(environment);
		return { line: `${name}: working, ${version}`, ok: true };
	} catch (error) {
		const message = (error as Error).message.trim().split("\n").join(" ");
		return { line: `${name}: failing: ${message}`, ok: false };
	}
}

/** The Personal sign-in settings, and the model that each Model role calls on a Personal sign-in of each provider. */
function personalSignInLines(config: InstanceConfig): string[] {
	const settings = config.personalSignIns;
	if (!settings) return ["Personal sign-ins: off"];
	const fallbackPayer = settings.fallback === "payer" ? `, Fallback Payer: @${settings.fallbackPayer}` : "";
	const lines = [`Personal sign-ins: on, fallback: ${settings.fallback}${fallbackPayer}`];
	// A role with no model for the provider of a Personal sign-in uses the fallback: the Instance Credential, or nothing.
	// With `fallback: payer`, the Fallback Payer's sign-in has no model for that role either.
	const unmapped = instanceNeverPays(settings)
		? "a Run on a Personal sign-in that needs it does not start"
		: "on a Personal sign-in, its calls use the Instance Credential";
	for (const role of config.modelRoles.values()) {
		if (role.personal.size === 0) lines.push(`Model role ${role.name} has no personal map: ${unmapped}`);
		for (const [provider, model] of role.personal) {
			lines.push(`Model role ${role.name} on a Personal sign-in of ${provider}: ${provider}/${model}`);
		}
	}
	return lines;
}

/**
 * `personal-sign-ins list`: the login, provider, time of connection and state of each Personal sign-in, never its
 * Credential. `store`: where the sign-ins are, such as the Instance aggregate on the Instance program.
 */
export async function listPersonalSignInsCommand(config: InstanceConfig, store?: SignInStoreOf): Promise<CommandOutput> {
	return operatorCommand(async () => {
		const entries = await listPersonalSignIns(config, store);
		if (entries.length === 0) return "No Member has a Personal sign-in.";
		return table([
			["Login", "Provider", "Connected", "State"],
			...entries.map((e) => [e.login, e.provider, new Date(e.connectedAt).toISOString(), e.state]),
		]);
	});
}

/** `personal-sign-ins remove <login>`: delete the Personal sign-in of a Member. Exit code 1 when there is none. */
export async function removePersonalSignInCommand(config: InstanceConfig, login: string, store?: SignInStoreOf): Promise<CommandOutput> {
	return operatorCommand(async () => {
		if (!(await removePersonalSignIn(config, login, store))) throw new PersonalSignInsError(`No Personal sign-in for ${login}.`);
		return `Removed the Personal sign-in of ${login.toLowerCase()}.`;
	});
}

async function operatorCommand(run: () => Promise<string>): Promise<CommandOutput> {
	try {
		return { code: 0, stdout: `${await run()}\n`, stderr: "" };
	} catch (error) {
		if (error instanceof PersonalSignInsError) return { code: 1, stdout: "", stderr: `${error.message}\n` };
		throw error;
	}
}

/** Columns of text, each as wide as its longest cell. */
function table(rows: readonly (readonly string[])[]): string {
	const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
	return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  ")).join("\n");
}

function text(lines: readonly string[]): string {
	return lines.map((line) => `${line}\n`).join("");
}
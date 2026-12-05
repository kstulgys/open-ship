// Setup state: an Instance whose config sets no GitHub App and no token broker. The Instance then answers only the setup page and the
// health check. The setup page creates the GitHub App from the deployed Instance, so the Operator needs no Docker on their own
// computer. A one-time Setup token from the Instance log guards the page. The page gives the new app to a store, which keeps it in
// the Instance aggregate, sealed with the sign-in key: every node of the Instance stack then reads it, with no restart.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import {
	CONFIG_YAML_ENV,
	configFromEnv,
	DEFAULT_DATA_DIR,
	DEFAULT_SERVER_HOST,
	DEFAULT_SERVER_PORT,
	DEFAULT_SIGN_IN_KEY_ENV,
	type Env,
	savedGitHubApp,
} from "../instance-config/instance-config.ts";
import { escapeHtml } from "../shared/html.ts";
import { type AppConversion, appManifest, exchangeCode, githubUrls, manifestForm, newAppUrl, pageResponse } from "./setup.ts";

export const SETUP_PATH = "/setup";
export const SETUP_TOKEN_FILE = "setup-token";

/** What setup state reads from an Instance config that sets no GitHub App. */
export interface SetupStateSettings {
	readonly dataDir: string;
	readonly host: string;
	readonly port: number;
	/** `github.base_url` of the Instance config, for GitHub Enterprise Server. */
	readonly apiUrl?: string;
	/** The variable that holds the sign-in key, which seals the keys of the new app, and its value when it is set. */
	readonly signInKey: { readonly env: string; readonly value: string | undefined };
	/** `dashboard.public_url` of the Instance config, when it is set. The log names the setup URL with it. */
	readonly publicUrl?: string;
}

/**
 * The setup state settings when the Instance config does not exist or sets no `github.app_id`, and the data folder has
 * no GitHub App from an earlier setup. `undefined` when the config or the data folder gives a GitHub App, or when the
 * config cannot be read or is not valid YAML: the Instance config loader then reports it.
 */
export async function readSetupState(
	configPath: string,
	env: Env,
	defaults: { host?: string; port?: number } = {},
): Promise<SetupStateSettings | undefined> {
	const fromEnv = configFromEnv(env);
	const path = resolve(configPath);
	let text: string | undefined;
	if (fromEnv) text = env[CONFIG_YAML_ENV];
	else {
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
		}
	}
	let raw: unknown = {};
	if (text !== undefined) {
		try {
			raw = parse(text) ?? {};
		} catch {
			return undefined;
		}
	}
	if (!isMapping(raw)) return undefined;
	const github = isMapping(raw.github) ? raw.github : {};
	// A token broker gives the Instance its GitHub tokens, so the Instance needs no GitHub App of its own.
	if (github.app_id !== undefined || github.token_broker !== undefined) return undefined;
	const baseDir = fromEnv ? process.cwd() : dirname(path);
	if (await savedGitHubApp(raw, baseDir)) return undefined;

	const server = isMapping(raw.server) ? raw.server : {};
	const dashboard = isMapping(raw.dashboard) ? raw.dashboard : {};
	const keyEnv = typeof raw.sign_in_key_env === "string" ? raw.sign_in_key_env : DEFAULT_SIGN_IN_KEY_ENV;
	return {
		dataDir: resolve(baseDir, typeof raw.data_dir === "string" ? raw.data_dir : DEFAULT_DATA_DIR),
		host: typeof server.host === "string" ? server.host : (defaults.host ?? DEFAULT_SERVER_HOST),
		port: typeof server.port === "number" ? server.port : (defaults.port ?? DEFAULT_SERVER_PORT),
		...(typeof github.base_url === "string" && { apiUrl: github.base_url }),
		...(typeof dashboard.public_url === "string" && { publicUrl: dashboard.public_url.replace(/\/+$/, "") }),
		signInKey: { env: keyEnv, value: env[keyEnv] || undefined },
	};
}

/** The text that answers each request other than the setup page and the health check while the Instance waits for setup. */
export const SETUP_WAIT_TEXT = "Open Ship waits for setup: no GitHub App is set.";

/** Where the setup page gives the new GitHub App: the Instance aggregate of the Instance. */
export interface SetupAppStore {
	/** Why the store cannot keep an app, such as a sign-in key that is not set; `undefined` when it can. */
	readonly missing?: string;
	/** Keep the new app. `false`: the Instance has an app from an earlier setup, which stays. */
	save(app: AppConversion): Promise<boolean>;
}

/** The setup page of an Instance in setup state, with its Setup token. The HTTP routes of the Instance program serve it. */
export interface SetupState {
	/** Answer a request to `/setup` or `/setup/callback`. With no `apps`, the page cannot keep a new app and says so. */
	handle(request: Request, apps?: SetupAppStore): Promise<Response>;
	/** The log line that names the setup URL with the Setup token, for a server at `serverUrl`. */
	notice(serverUrl: string): string;
}

/**
 * Open the setup page. It makes the Setup token, or reads the one that an earlier start made. `log` gets the line that
 * says the GitHub App exists, and each error.
 */
export async function openSetupState(settings: SetupStateSettings, options: { log: (message: string) => void }): Promise<SetupState> {
	const { githubUrl, apiUrl } = githubUrls({ apiUrl: settings.apiUrl });
	const tokenFile = join(settings.dataDir, SETUP_TOKEN_FILE);
	let token: string | undefined = await setupToken(tokenFile);
	let finished = false;

	async function answer(request: Request, apps: SetupAppStore): Promise<Response> {
		const url = new URL(request.url);
		if (finished || token === undefined) {
			return pageResponse(409, "Setup has ended", "<p>The GitHub App exists. Open Ship starts with it in a few seconds.</p>");
		}
		if (url.pathname === SETUP_PATH) {
			if (!sameSecret(url.searchParams.get("token"), token)) {
				return pageResponse(403, "Setup token needed", "<p>Open the setup URL with the Setup token from the Instance log.</p>");
			}
			// Stop before GitHub creates an app that the Instance cannot keep.
			if (apps.missing !== undefined) return pageResponse(503, "Setup cannot keep the GitHub App", `<p>${escapeHtml(apps.missing)}</p>`);
			return setupPage(request, url, token);
		}
		const code = url.searchParams.get("code");
		if (!sameSecret(url.searchParams.get("state"), stateOf(token)) || !code) {
			return pageResponse(403, "Setup refused", "<p>The answer from GitHub does not belong to this setup. Start again from the setup URL in the Instance log.</p>");
		}
		if (apps.missing !== undefined) return pageResponse(503, "Setup cannot keep the GitHub App", `<p>${escapeHtml(apps.missing)}</p>`);
		finished = true;
		let done: { body: string; created: string };
		try {
			done = await finish(code, apps);
		} catch (error) {
			finished = false;
			throw error;
		}
		// The Setup token is gone before the answer goes out, so a client that reads the answer never finds it.
		token = undefined;
		await rm(tokenFile, { force: true });
		options.log(done.created);
		return pageResponse(200, "GitHub App created", done.body);
	}

	function setupPage(request: Request, url: URL, token: string): Response {
		const asked = url.searchParams.get("url")?.trim();
		const publicUrl = (asked && /^https?:\/\//.test(asked) && URL.canParse(asked) ? asked : requestUrl(request)).replace(/\/+$/, "");
		const org = url.searchParams.get("org")?.trim() || undefined;
		const manifest = appManifest({
			name: org ? `open-ship-${org}` : "open-ship",
			publicUrl,
			redirectUrl: `${publicUrl}${SETUP_PATH}/callback`,
		});
		return pageResponse(
			200,
			"Create the Open Ship GitHub App",
			`<p>GitHub opens with the app settings filled in. GitHub sends webhooks to <code>${escapeHtml(publicUrl)}/webhooks/github</code>${
				org ? `, and the app belongs to the organization <code>${escapeHtml(org)}</code>` : ", and the app belongs to your personal account"
			}. Check the name on GitHub, then select <b>Create GitHub App</b>.</p>
${manifestForm(newAppUrl(githubUrl, org, stateOf(token)), manifest)}
<h2>Change the settings</h2>
<form id="settings" method="get" action="${SETUP_PATH}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<p><label>Public URL of the Instance <input type="url" name="url" value="${escapeHtml(publicUrl)}" size="50"></label></p>
<p><label>Organization (leave empty for your personal account) <input type="text" name="org" value="${escapeHtml(org ?? "")}"></label></p>
<button type="submit">Use these settings</button>
</form>`,
		);
	}

	/** Create the GitHub App from the code that GitHub sent, give it to `apps`, and return the page that says what comes next. */
	async function finish(code: string, apps: SetupAppStore): Promise<{ body: string; created: string }> {
		const app = await exchangeCode(code, apiUrl);
		const installUrl = `${app.html_url}/installations/new`;
		const install = `<p>Next, <a href="${escapeHtml(installUrl)}">install the app</a> on the Repos that Open Ship serves, and add each Repo to <code>repos:</code> in the Instance config.</p>`;
		if (!(await apps.save(app))) {
			return {
				created: `GitHub created the app ${app.slug ?? app.id} (app ID ${app.id}), but the Instance has a GitHub App from an earlier setup and keeps that one.`,
				body: `<p>The Instance has a GitHub App from an earlier setup and keeps it. Delete the new app on GitHub: <a href="${escapeHtml(app.html_url)}">${escapeHtml(app.html_url)}</a>.</p>`,
			};
		}
		return {
			created: `Created the GitHub App ${app.slug ?? app.id} (app ID ${app.id}). Open Ship keeps it in the Instance aggregate and runs with it now, with no restart.`,
			body: `<p>Open Ship keeps the app in the Instance aggregate, with its keys sealed with the sign-in key. Open Ship runs with the app now: no restart is needed, and the Instance config needs no <code>github</code> keys for it.</p>${install}`,
		};
	}

	/** What the page says when the program gives it nowhere to keep a new app. */
	const nowhere: SetupAppStore = {
		missing: "This Instance program keeps no GitHub App from the setup page.",
		save: async () => false,
	};

	return {
		async handle(request, apps = nowhere) {
			let response: Response;
			try {
				response = await answer(request, apps);
			} catch (error) {
				options.log(`Setup failed: ${(error as Error).message}`);
				response = pageResponse(500, "Setup failed", `<p>${escapeHtml((error as Error).message)}</p>`);
			}
			// The setup pages carry the Setup token and the app keys: no cache keeps them, and no link sends their URL on.
			response.headers.set("cache-control", "no-store");
			response.headers.set("referrer-policy", "no-referrer");
			return response;
		},
		notice(serverUrl) {
			const base = settings.publicUrl ?? serverUrl;
			return (
				`No GitHub App is set, so Open Ship waits for setup. To create the GitHub App, open ${base}${SETUP_PATH}?token=${token} in a browser.` +
				(settings.publicUrl ? "" : ` Use the public URL of the Instance in place of ${serverUrl}.`)
			);
		},
	};
}

/** Whether `path` is the setup page or its callback. */
export function isSetupPath(path: string): boolean {
	return path === SETUP_PATH || path === `${SETUP_PATH}/callback`;
}

/** The Setup token in `file`, or a new one: 32 random bytes as hex, written with mode 0600. */
async function setupToken(file: string): Promise<string> {
	try {
		const kept = (await readFile(file, "utf8")).trim();
		if (/^[0-9a-f]{64}$/.test(kept)) return kept;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	await mkdir(dirname(file), { recursive: true });
	const token = randomBytes(32).toString("hex");
	await writeFile(file, `${token}\n`, { mode: 0o600 });
	return token;
}

/** The state value of the manifest flow. It comes from the token, and GitHub, which sees it, cannot get the token back. */
function stateOf(token: string): string {
	return createHmac("sha256", token).update("open-ship setup state").digest("hex");
}

function sameSecret(given: string | null, expected: string): boolean {
	if (given === null) return false;
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** The URL that the browser used, from the request host. A proxy in front of the Instance names the protocol. */
function requestUrl(request: Request): string {
	const first = (value: string | null) => value?.split(",")[0]?.trim() || undefined;
	const url = new URL(request.url);
	const proto = first(request.headers.get("x-forwarded-proto")) ?? url.protocol.replace(/:$/, "");
	const host = first(request.headers.get("x-forwarded-host")) ?? request.headers.get("host") ?? url.host;
	return `${proto}://${host}`;
}

function isMapping(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

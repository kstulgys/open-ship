// Setup state: an Instance whose config sets no GitHub App and no token broker. `serve` then answers only the setup page and the health
// check. The setup page creates the GitHub App from the deployed Instance, so the Operator needs no Docker on their own
// computer. A one-time Setup token from the Instance log guards the page.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import {
	CONFIG_YAML_ENV,
	configFromEnv,
	DEFAULT_DATA_DIR,
	DEFAULT_SERVER_HOST,
	DEFAULT_SERVER_PORT,
	type Env,
	savedGitHubApp,
} from "../instance-config/instance-config.ts";
import { escapeHtml } from "../shared/html.ts";
import { appManifest, exchangeCode, githubUrls, manifestForm, newAppUrl, page, writeAppKeys, writeGitHubKeys } from "./setup.ts";

export const SETUP_PATH = "/setup";
export const SETUP_TOKEN_FILE = "setup-token";

/** What setup state reads from an Instance config that sets no GitHub App. */
export interface SetupStateSettings {
	readonly dataDir: string;
	readonly host: string;
	readonly port: number;
	/** `github.base_url` of the Instance config, for GitHub Enterprise Server. */
	readonly apiUrl?: string;
	/**
	 * Where the `github` keys go: the config file when the Instance can write it. Else (`data-folder`) they go nowhere,
	 * and after a restart the Instance reads the app from the data folder.
	 */
	readonly target: { readonly kind: "file"; readonly path: string } | { readonly kind: "data-folder" };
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
	const writable = !fromEnv && (await canWrite(text === undefined ? dirname(path) : path));
	return {
		dataDir: resolve(baseDir, typeof raw.data_dir === "string" ? raw.data_dir : DEFAULT_DATA_DIR),
		host: typeof server.host === "string" ? server.host : (defaults.host ?? DEFAULT_SERVER_HOST),
		port: typeof server.port === "number" ? server.port : (defaults.port ?? DEFAULT_SERVER_PORT),
		...(typeof github.base_url === "string" && { apiUrl: github.base_url }),
		...(typeof dashboard.public_url === "string" && { publicUrl: dashboard.public_url.replace(/\/+$/, "") }),
		target: writable ? { kind: "file", path } : { kind: "data-folder" },
	};
}

export interface SetupStateServer {
	readonly url: string;
	close(): Promise<void>;
}

/**
 * Start the HTTP server of setup state. It answers `/setup`, `/setup/callback` and `/healthz`, and each other path with
 * 503. At start it makes the Setup token, or reads the one that an earlier start made, and logs the setup URL with it.
 */
export async function startSetupState(
	settings: SetupStateSettings,
	options: { log: (message: string) => void; healthPath: string },
): Promise<SetupStateServer> {
	const { githubUrl, apiUrl } = githubUrls({ apiUrl: settings.apiUrl });
	const tokenFile = join(settings.dataDir, SETUP_TOKEN_FILE);
	let token: string | undefined = await setupToken(tokenFile);
	let finished = false;

	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			options.log(`Setup failed: ${(error as Error).message}`);
			if (!res.headersSent) page(res, 500, "Setup failed", `<p>${escapeHtml((error as Error).message)}</p>`);
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method === "GET" && url.pathname === options.healthPath) {
			res
				.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
				.end(JSON.stringify({ status: "setup" }));
			return;
		}
		if (url.pathname !== SETUP_PATH && url.pathname !== `${SETUP_PATH}/callback`) {
			res.writeHead(503, { "content-type": "text/plain; charset=utf-8" }).end("Open Ship waits for setup: no GitHub App is set.");
			return;
		}
		// The setup pages carry the Setup token and the app keys: no cache keeps them, and no link sends their URL on.
		res.setHeader("cache-control", "no-store");
		res.setHeader("referrer-policy", "no-referrer");
		if (finished || token === undefined) {
			page(res, 409, "Setup has ended", "<p>The GitHub App exists. Restart the Instance to start Open Ship with it.</p>");
			return;
		}
		if (url.pathname === SETUP_PATH) {
			if (!sameSecret(url.searchParams.get("token"), token)) {
				page(res, 403, "Setup token needed", "<p>Open the setup URL with the Setup token from the Instance log.</p>");
				return;
			}
			setupPage(req, res, url, token);
			return;
		}
		const code = url.searchParams.get("code");
		if (!sameSecret(url.searchParams.get("state"), stateOf(token)) || !code) {
			page(res, 403, "Setup refused", "<p>The answer from GitHub does not belong to this setup. Start again from the setup URL in the Instance log.</p>");
			return;
		}
		finished = true;
		let done: { body: string; created: string };
		try {
			done = await finish(code);
		} catch (error) {
			finished = false;
			throw error;
		}
		// The Setup token is gone before the answer goes out, so a client that reads the answer never finds it.
		token = undefined;
		await rm(tokenFile, { force: true });
		page(res, 200, "GitHub App created", done.body);
		options.log(done.created);
	}

	function setupPage(req: IncomingMessage, res: ServerResponse, url: URL, token: string): void {
		const asked = url.searchParams.get("url")?.trim();
		const publicUrl = (asked && /^https?:\/\//.test(asked) && URL.canParse(asked) ? asked : requestUrl(req)).replace(/\/+$/, "");
		const org = url.searchParams.get("org")?.trim() || undefined;
		const manifest = appManifest({
			name: org ? `open-ship-${org}` : "open-ship",
			publicUrl,
			redirectUrl: `${publicUrl}${SETUP_PATH}/callback`,
		});
		page(
			res,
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

	/** Create the GitHub App from the code that GitHub sent, write its keys, and return the page that says what comes next. */
	async function finish(code: string): Promise<{ body: string; created: string }> {
		const app = await exchangeCode(code, apiUrl);
		const files = await writeAppKeys(settings.dataDir, app);
		const installUrl = `${app.html_url}/installations/new`;
		const install = `<p>Next, <a href="${escapeHtml(installUrl)}">install the app</a> on the Repos that Open Ship serves, and add each Repo to <code>repos:</code> in the Instance config.</p>`;
		const appDir = dirname(files.keyFile);
		if (settings.target.kind === "file") {
			await writeGitHubKeys(settings.target.path, { appId: app.id, files }, { dataDir: settings.dataDir });
			return {
				created: `Created the GitHub App ${app.slug ?? app.id} (app ID ${app.id}). Restart the Instance to start Open Ship with it.`,
				body: `<p>Open Ship wrote the app keys to <code>${escapeHtml(appDir)}</code> and the <code>github</code> keys to <code>${escapeHtml(settings.target.path)}</code>. Restart the Instance to start Open Ship with the app.</p>${install}`,
			};
		}
		return {
			created: `Created the GitHub App ${app.slug ?? app.id} (app ID ${app.id}) in ${appDir}. Restart (redeploy) the Instance: it then reads the app from that folder.`,
			body: `<p>Open Ship wrote the app ID and keys to <code>${escapeHtml(appDir)}</code>. Restart (redeploy) the Instance: it then reads the app from that folder, so the Instance config needs no <code>github</code> keys.</p>${install}`,
		};
	}

	await new Promise<void>((resolveListen, reject) => {
		server.once("error", reject);
		server.listen(settings.port, settings.host, () => {
			server.off("error", reject);
			resolveListen();
		});
	});
	const address = server.address() as AddressInfo;
	const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
	const url = `http://${host}:${address.port}`;
	const base = settings.publicUrl ?? url;
	options.log(
		`No GitHub App is set, so Open Ship waits for setup. To create the GitHub App, open ${base}${SETUP_PATH}?token=${token} in a browser.` +
			(settings.publicUrl ? "" : ` Use the public URL of the Instance in place of ${url}.`),
	);
	return {
		url,
		close: () =>
			new Promise<void>((resolveClose) => {
				server.close(() => resolveClose());
				server.closeAllConnections();
			}),
	};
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
function requestUrl(req: IncomingMessage): string {
	const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim();
	const proto = first(req.headers["x-forwarded-proto"]) ?? ("encrypted" in req.socket && req.socket.encrypted ? "https" : "http");
	const host = first(req.headers["x-forwarded-host"]) ?? req.headers.host ?? "localhost";
	return `${proto}://${host}`;
}

async function canWrite(path: string): Promise<boolean> {
	try {
		await access(path, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

function isMapping(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

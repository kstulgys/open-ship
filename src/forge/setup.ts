// The GitHub App manifest flow behind `open-ship setup`. It serves a local page that posts the app manifest to GitHub.
// GitHub creates the app and sends the browser back with a code. Setup exchanges the code for the app ID and keys and
// writes them where the Instance config expects them.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Octokit } from "@octokit/rest";
import { parseDocument } from "yaml";
import { GITHUB_APP_FILES, githubAppFolder } from "../instance-config/instance-config.ts";
import { escapeHtml } from "../shared/html.ts";

/**
 * Repository permissions that Open Ship needs, plus `members` (organization) for Seats in team rules. `merge_queues`
 * lets the Merge queue stamp read which pull requests a merge group holds. `actions` lets the Steward run a failed
 * GitHub Actions job again.
 */
export const APP_PERMISSIONS = {
	actions: "write",
	contents: "write",
	pull_requests: "write",
	checks: "write",
	issues: "write",
	members: "read",
	metadata: "read",
	statuses: "read",
	merge_queues: "read",
} as const;

/** Webhook events that Open Ship handles. */
export const APP_EVENTS = [
	"pull_request",
	"pull_request_review",
	"pull_request_review_comment",
	"pull_request_review_thread",
	"issue_comment",
	"check_run",
	"check_suite",
	"status",
	"push",
	"merge_group",
] as const;

export const WEBHOOK_PATH = "/webhooks/github";

export interface SetupOptions {
	/** The public HTTPS URL of the Instance. GitHub sends webhooks to `<publicUrl>/webhooks/github`. */
	readonly publicUrl: string;
	/** The Instance config file. Setup creates it from `examplePath` when it does not exist. */
	readonly configPath: string;
	/** Create the app in this organization. The default is the personal account of the signed-in user. */
	readonly org?: string;
	/** The app name. GitHub lets the Operator change it before the app is created. */
	readonly name?: string;
	/** The GitHub web URL. Set it for GitHub Enterprise Server. */
	readonly githubUrl?: string;
	/** The GitHub REST API URL. The default comes from `githubUrl`. */
	readonly apiUrl?: string;
	/** The example Instance config to copy when `configPath` does not exist. */
	readonly examplePath?: string;
	/** Where the local setup page listens. The browser must reach it at `http://localhost:<port>`. */
	readonly host?: string;
	readonly port?: number;
}

export interface CreatedApp {
	readonly appId: number;
	readonly slug: string;
	/** The page where the Operator installs the app on Repos. */
	readonly installUrl: string;
}

export interface Setup {
	/** The local page to open in a browser. */
	readonly url: string;
	/** Resolves when the app exists and its keys are written. Rejects when the code exchange or a write fails. */
	readonly done: Promise<CreatedApp>;
	close(): Promise<void>;
}

export async function startSetup(options: SetupOptions): Promise<Setup> {
	const githubUrl = (options.githubUrl ?? "https://github.com").replace(/\/+$/, "");
	const publicUrl = options.publicUrl.replace(/\/+$/, "");
	const state = randomBytes(16).toString("hex");
	let resolveDone!: (app: CreatedApp) => void;
	let rejectDone!: (error: unknown) => void;
	const done = new Promise<CreatedApp>((resolve, reject) => {
		resolveDone = resolve;
		rejectDone = reject;
	});
	done.catch(() => {});
	let localUrl = "";
	let finished = false;

	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			if (!res.headersSent) page(res, 500, "Setup failed", `<p>${escapeHtml(String(error))}</p>`);
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method === "GET" && url.pathname === "/") {
			const manifest = appManifest({
				name: options.name ?? (options.org ? `open-ship-${options.org}` : "open-ship"),
				publicUrl,
				redirectUrl: `${localUrl}/callback`,
			});
			const action = newAppUrl(githubUrl, options.org, state);
			page(
				res,
				200,
				"Create the Open Ship GitHub App",
				`<p>GitHub opens with the app settings filled in. Check the name, then select <b>Create GitHub App</b>.</p>
${manifestForm(action, manifest)}
<script>document.getElementById("manifest").submit();</script>`,
			);
			return;
		}
		if (req.method === "GET" && url.pathname === "/callback") {
			const code = url.searchParams.get("code");
			if (finished) {
				page(res, 409, "Setup already ran", "<p>This setup has already finished. Run <code>open-ship setup</code> again for a new app.</p>");
				return;
			}
			if (url.searchParams.get("state") !== state || !code) {
				page(res, 400, "Setup failed", "<p>The answer from GitHub does not belong to this setup. Start again from the setup page.</p>");
				return;
			}
			finished = true;
			try {
				const created = await createApp(code, { ...options, githubUrl });
				page(
					res,
					200,
					"GitHub App created",
					`<p>Open Ship wrote the app ID and keys to the Instance config. Next, <a href="${escapeHtml(created.installUrl)}">install the app</a> on the Repos that Open Ship serves.</p>`,
				);
				resolveDone(created);
			} catch (error) {
				page(res, 500, "Setup failed", `<p>${escapeHtml(String(error))}</p>`);
				rejectDone(error);
			}
			return;
		}
		page(res, 404, "Not found", "");
	}

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 3000, options.host ?? "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	localUrl = `http://localhost:${(server.address() as AddressInfo).port}`;

	return {
		url: localUrl,
		done,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

const DEFAULT_EXAMPLE = fileURLToPath(new URL("../../open-ship.example.yml", import.meta.url));

/** The GitHub App manifest: the app settings that GitHub fills in on its page. */
export function appManifest(options: { name: string; publicUrl: string; redirectUrl: string }): Record<string, unknown> {
	return {
		name: options.name,
		url: options.publicUrl,
		hook_attributes: { url: `${options.publicUrl}${WEBHOOK_PATH}`, active: true },
		redirect_url: options.redirectUrl,
		// The dashboard signs people in with the app's OAuth flow and gets them back here.
		callback_urls: [`${options.publicUrl}/auth/callback`],
		public: false,
		default_permissions: APP_PERMISSIONS,
		default_events: APP_EVENTS,
	};
}

/** The GitHub page that creates an app from a manifest, for a personal account or for an organization. */
export function newAppUrl(githubUrl: string, org: string | undefined, state: string): string {
	const path = org ? `/organizations/${encodeURIComponent(org)}/settings/apps/new` : "/settings/apps/new";
	return `${githubUrl}${path}?state=${encodeURIComponent(state)}`;
}

/** The form that posts the manifest to GitHub. */
export function manifestForm(action: string, manifest: Record<string, unknown>): string {
	return `<form id="manifest" method="post" action="${escapeHtml(action)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<button type="submit">Continue to GitHub</button>
</form>`;
}

/** The GitHub web URL and REST API URL. Each one comes from the other when it is not given. */
export function githubUrls(options: { githubUrl?: string; apiUrl?: string }): { githubUrl: string; apiUrl: string; isGitHubCom: boolean } {
	const apiFromOptions = options.apiUrl?.replace(/\/+$/, "");
	const githubUrl = (
		options.githubUrl ??
		(apiFromOptions === undefined || apiFromOptions === "https://api.github.com" ? "https://github.com" : apiFromOptions.replace(/\/api\/v3$/, ""))
	).replace(/\/+$/, "");
	const isGitHubCom = githubUrl === "https://github.com";
	const apiUrl = apiFromOptions ?? (isGitHubCom ? "https://api.github.com" : `${githubUrl}/api/v3`);
	return { githubUrl, apiUrl, isGitHubCom };
}

/** The new app that GitHub returns for a manifest code. */
export interface AppConversion {
	readonly id: number;
	readonly slug?: string | null;
	readonly pem: string;
	readonly webhook_secret: string;
	readonly client_id: string;
	readonly client_secret: string;
	readonly html_url: string;
}

/** Exchange the manifest code for the new app and its keys. */
export async function exchangeCode(code: string, apiUrl: string): Promise<AppConversion> {
	const { data } = await new Octokit({ baseUrl: apiUrl }).request("POST /app-manifests/{code}/conversions", { code });
	if (!data.pem || !data.webhook_secret) throw new Error("GitHub did not return the app keys");
	return data as AppConversion;
}

/** The files that `writeAppKeys` writes. */
export interface AppKeyFiles {
	readonly keyFile: string;
	readonly secretFile: string;
}

/** Write the app keys to `<dataDir>/github-app/`, each with mode 0600, and the app ID, slug and client ID to `app.json`. */
export async function writeAppKeys(dataDir: string, app: AppConversion): Promise<AppKeyFiles> {
	const appDir = githubAppFolder(dataDir);
	await mkdir(appDir, { recursive: true, mode: 0o700 });
	const keyFile = join(appDir, GITHUB_APP_FILES.privateKey);
	const secretFile = join(appDir, GITHUB_APP_FILES.webhookSecret);
	await writeSecret(keyFile, app.pem);
	await writeSecret(secretFile, app.webhook_secret);
	await writeSecret(join(appDir, GITHUB_APP_FILES.clientSecret), app.client_secret);
	const info = { id: app.id, slug: app.slug, client_id: app.client_id, html_url: app.html_url };
	// The key files exist before app.json, so an Instance that finds app.json also finds the keys.
	await writeFile(join(appDir, GITHUB_APP_FILES.info), `${JSON.stringify(info, null, 2)}\n`);
	return { keyFile, secretFile };
}

/**
 * Set the `github` keys of the new app in the Instance config file, and keep the other lines and the comments. When the
 * file does not exist, start from the example; `dataDir` then replaces the `data_dir` of the example.
 */
export async function writeGitHubKeys(
	configPath: string,
	app: { appId: number; files: AppKeyFiles; baseUrl?: string },
	options: { examplePath?: string; dataDir?: string } = {},
): Promise<void> {
	const path = resolve(configPath);
	const configDir = dirname(path);
	const fromConfig = (file: string) => {
		const relativePath = relative(configDir, file);
		return relativePath.startsWith("..") || isAbsolute(relativePath) ? file : `./${relativePath}`;
	};
	let text: string;
	let created = false;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		text = await readFile(options.examplePath ?? DEFAULT_EXAMPLE, "utf8");
		created = true;
	}
	const doc = parseDocument(text);
	if (created && options.dataDir !== undefined) doc.set("data_dir", fromConfig(options.dataDir));
	doc.setIn(["github", "app_id"], app.appId);
	doc.deleteIn(["github", "private_key_env"]);
	doc.setIn(["github", "private_key_file"], fromConfig(app.files.keyFile));
	doc.deleteIn(["github", "webhook_secret_env"]);
	doc.setIn(["github", "webhook_secret_file"], fromConfig(app.files.secretFile));
	if (app.baseUrl !== undefined) doc.setIn(["github", "base_url"], app.baseUrl);
	await mkdir(configDir, { recursive: true });
	await writeFile(`${path}.tmp`, doc.toString());
	await rename(`${path}.tmp`, path);
}

/** Exchange the manifest code for the new app, write its keys to the data folder and point the Instance config at them. */
async function createApp(code: string, options: SetupOptions & { githubUrl: string }): Promise<CreatedApp> {
	const { apiUrl, isGitHubCom } = githubUrls(options);
	const data = await exchangeCode(code, apiUrl);

	const configPath = resolve(options.configPath);
	let text: string;
	try {
		text = await readFile(configPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		text = await readFile(options.examplePath ?? DEFAULT_EXAMPLE, "utf8");
	}
	const dataDir = resolve(dirname(configPath), String(parseDocument(text).get("data_dir") ?? "./data"));
	const files = await writeAppKeys(dataDir, data);
	await writeGitHubKeys(configPath, { appId: data.id, files, ...(!isGitHubCom && { baseUrl: apiUrl }) }, { examplePath: options.examplePath });

	return { appId: data.id, slug: data.slug ?? "", installUrl: `${data.html_url}/installations/new` };
}

/** Write a file that only the owner can read, replacing any earlier one. */
async function writeSecret(path: string, value: string): Promise<void> {
	await writeFile(`${path}.tmp`, value, { mode: 0o600 });
	await rename(`${path}.tmp`, path);
}

export function page(res: ServerResponse, status: number, title: string, body: string): void {
	res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(pageHtml(title, body));
}

/** The same page as `page`, as a web response. */
export function pageResponse(status: number, title: string, body: string): Response {
	return new Response(pageHtml(title, body), { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

function pageHtml(title: string, body: string): string {
	return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}


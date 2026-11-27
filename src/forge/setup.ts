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
			const manifest = {
				name: options.name ?? (options.org ? `open-ship-${options.org}` : "open-ship"),
				url: publicUrl,
				hook_attributes: { url: `${publicUrl}${WEBHOOK_PATH}`, active: true },
				redirect_url: `${localUrl}/callback`,
				// The dashboard signs people in with the app's OAuth flow and gets them back here.
				callback_urls: [`${publicUrl}/auth/callback`],
				public: false,
				default_permissions: APP_PERMISSIONS,
				default_events: APP_EVENTS,
			};
			const newAppPath = options.org
				? `/organizations/${encodeURIComponent(options.org)}/settings/apps/new`
				: "/settings/apps/new";
			const action = `${githubUrl}${newAppPath}?state=${state}`;
			page(
				res,
				200,
				"Create the Open Ship GitHub App",
				`<p>GitHub opens with the app settings filled in. Check the name, then select <b>Create GitHub App</b>.</p>
<form id="manifest" method="post" action="${escapeHtml(action)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<button type="submit">Continue to GitHub</button>
</form>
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

/** Exchange the manifest code for the new app, write its keys to the data folder and point the Instance config at them. */
async function createApp(code: string, options: SetupOptions & { githubUrl: string }): Promise<CreatedApp> {
	const isGitHubCom = options.githubUrl === "https://github.com";
	const apiUrl = options.apiUrl ?? (isGitHubCom ? "https://api.github.com" : `${options.githubUrl}/api/v3`);
	const { data } = await new Octokit({ baseUrl: apiUrl }).request("POST /app-manifests/{code}/conversions", { code });
	if (!data.pem || !data.webhook_secret) throw new Error("GitHub did not return the app keys");

	const configPath = resolve(options.configPath);
	const configDir = dirname(configPath);
	let text: string;
	try {
		text = await readFile(configPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		text = await readFile(options.examplePath ?? DEFAULT_EXAMPLE, "utf8");
	}
	const doc = parseDocument(text);
	const dataDir = resolve(configDir, String(doc.get("data_dir") ?? "./data"));
	const appDir = join(dataDir, "github-app");
	await mkdir(appDir, { recursive: true, mode: 0o700 });
	const keyFile = join(appDir, "private-key.pem");
	const secretFile = join(appDir, "webhook-secret");
	await writeSecret(keyFile, data.pem);
	await writeSecret(secretFile, data.webhook_secret);
	await writeSecret(join(appDir, "client-secret"), data.client_secret);
	const info = { id: data.id, slug: data.slug, client_id: data.client_id, html_url: data.html_url };
	await writeFile(join(appDir, "app.json"), `${JSON.stringify(info, null, 2)}\n`);

	const fromConfig = (file: string) => {
		const path = relative(configDir, file);
		return path.startsWith("..") || isAbsolute(path) ? file : `./${path}`;
	};
	doc.setIn(["github", "app_id"], data.id);
	doc.deleteIn(["github", "private_key_env"]);
	doc.setIn(["github", "private_key_file"], fromConfig(keyFile));
	doc.deleteIn(["github", "webhook_secret_env"]);
	doc.setIn(["github", "webhook_secret_file"], fromConfig(secretFile));
	if (!isGitHubCom) doc.setIn(["github", "base_url"], apiUrl);
	await mkdir(configDir, { recursive: true });
	await writeFile(`${configPath}.tmp`, doc.toString());
	await rename(`${configPath}.tmp`, configPath);

	return { appId: data.id, slug: data.slug ?? "", installUrl: `${data.html_url}/installations/new` };
}

/** Write a file that only the owner can read, replacing any earlier one. */
async function writeSecret(path: string, value: string): Promise<void> {
	await writeFile(`${path}.tmp`, value, { mode: 0o600 });
	await rename(`${path}.tmp`, path);
}

function page(res: ServerResponse, status: number, title: string, body: string): void {
	res
		.writeHead(status, { "content-type": "text/html; charset=utf-8" })
		.end(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`);
}


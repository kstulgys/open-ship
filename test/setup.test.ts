import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startSetup, type Setup } from "../src/forge/setup.ts";
import { loadInstanceConfig } from "../src/instance-config/instance-config.ts";

const PUBLIC_URL = "https://open-ship.example.com";

const CONFIG = `# Instance config for the setup tests.
data_dir: ./data

github:
  app_id: 123456
  private_key_env: GITHUB_APP_PRIVATE_KEY
  webhook_secret_env: GITHUB_WEBHOOK_SECRET

credentials:
  anthropic:
    type: api_key
    env: ANTHROPIC_API_KEY

model_roles:
  lens:
    provider: anthropic
    model: claude-haiku-4-5
    credential: anthropic

repos:
  - acme/app
`;

const CONVERSION = {
	id: 4242,
	slug: "open-ship-acme",
	pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIEfake\n-----END RSA PRIVATE KEY-----\n",
	webhook_secret: "whsec-from-github",
	client_id: "Iv1.abc123",
	client_secret: "client-secret-from-github",
	html_url: "https://github.com/apps/open-ship-acme",
};

/** The part of the GitHub REST API that the manifest flow calls: it exchanges a code for the new app. */
class FakeGitHubApi {
	readonly conversions: string[] = [];
	#server: Server | undefined;
	url = "";

	async start(): Promise<void> {
		this.#server = createServer((req, res) => {
			const match = /^\/app-manifests\/([^/]+)\/conversions$/.exec(req.url ?? "");
			if (req.method === "POST" && match) {
				this.conversions.push(match[1]!);
				res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(CONVERSION));
				return;
			}
			res.writeHead(404, { "content-type": "application/json" }).end('{"message":"Not Found"}');
		});
		await new Promise<void>((resolve) => this.#server!.listen(0, "127.0.0.1", resolve));
		this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
	}

	async stop(): Promise<void> {
		await new Promise<void>((resolve) => this.#server?.close(() => resolve()));
	}
}

/** Read the form on the setup page: where it posts and the manifest it sends. */
async function readSetupPage(url: string): Promise<{ action: string; manifest: Record<string, any> }> {
	const html = await (await fetch(url)).text();
	const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1];
	const value = /name="manifest"[^>]*value="([^"]*)"/.exec(html)?.[1];
	if (!action || value === undefined) throw new Error(`No manifest form on the setup page:\n${html}`);
	const unescape = (s: string) =>
		s.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&#39;", "'").replaceAll("&amp;", "&");
	return { action: unescape(action), manifest: JSON.parse(unescape(value)) };
}

describe("open-ship setup", () => {
	let folder: string;
	let api: FakeGitHubApi;
	let setup: Setup | undefined;
	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-setup-"));
		api = new FakeGitHubApi();
		await api.start();
	});
	afterEach(async () => {
		await setup?.close();
		setup = undefined;
		await api.stop();
		await rm(folder, { recursive: true, force: true });
	});

	async function start(options: { org?: string; config?: string | null } = {}): Promise<Setup> {
		const configPath = join(folder, "open-ship.yml");
		if (options.config !== null) await writeFile(configPath, options.config ?? CONFIG);
		setup = await startSetup({
			publicUrl: PUBLIC_URL,
			configPath,
			org: options.org,
			apiUrl: api.url,
			host: "127.0.0.1",
			port: 0,
		});
		return setup;
	}

	it("asks GitHub for an app with the permissions, events and webhook URL that Open Ship needs", async () => {
		const setup = await start();

		const { action, manifest } = await readSetupPage(setup.url);

		expect(action).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?state=\w+$/);
		expect(manifest).toMatchObject({
			url: PUBLIC_URL,
			hook_attributes: { url: `${PUBLIC_URL}/webhooks/github`, active: true },
			redirect_url: `${setup.url}/callback`,
			public: false,
			default_permissions: {
				contents: "write",
				pull_requests: "write",
				checks: "write",
				issues: "write",
				members: "read",
				metadata: "read",
			},
		});
		expect(manifest.default_events).toEqual(
			expect.arrayContaining([
				"pull_request",
				"pull_request_review",
				"pull_request_review_comment",
				"pull_request_review_thread",
				"issue_comment",
				"check_run",
				"check_suite",
			]),
		);
	});

	it("writes the app ID and keys where the Instance config reads them", async () => {
		const setup = await start();
		const { action } = await readSetupPage(setup.url);
		const state = new URL(action).searchParams.get("state");

		const response = await fetch(`${setup.url}/callback?code=c0de&state=${state}`);
		const created = await setup.done;

		expect(response.status).toBe(200);
		expect(await response.text()).toContain("https://github.com/apps/open-ship-acme/installations/new");
		expect(created).toEqual({
			appId: 4242,
			slug: "open-ship-acme",
			installUrl: "https://github.com/apps/open-ship-acme/installations/new",
		});
		expect(api.conversions).toEqual(["c0de"]);
		const configPath = join(folder, "open-ship.yml");
		const config = await loadInstanceConfig(configPath, { ANTHROPIC_API_KEY: "sk-test" });
		expect(config.github).toMatchObject({
			appId: "4242",
			privateKey: CONVERSION.pem,
			webhookSecret: CONVERSION.webhook_secret,
		});
		expect(await readFile(configPath, "utf8")).toContain("# Instance config for the setup tests.");
		for (const name of ["private-key.pem", "webhook-secret", "client-secret"]) {
			expect((await stat(join(folder, "data", "github-app", name))).mode & 0o777).toBe(0o600);
		}
	});
});

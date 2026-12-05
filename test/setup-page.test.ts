import { access, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONVERSION, FakeGitHubApi, readSetupPage } from "./harness/fake-github-api.ts";
import { type TestInstanceOptions, TestInstance } from "./harness/test-instance.ts";
import { pullRequestPayload, signPayload } from "./harness/webhooks.ts";

/** The key that seals the GitHub App keys in the Instance aggregate. */
const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };

/** The setup URL that the Instance logged, with its Setup token. */
function setupUrlIn(logs: readonly string[]): URL {
	const lines = logs.filter((line) => /\/setup\?token=/.test(line));
	expect(lines).toHaveLength(1);
	return new URL(/(http\S+\/setup\?token=\w+)/.exec(lines[0]!)![1]!);
}

describe("Setup page on an Instance with no GitHub App", () => {
	const start = (options: TestInstanceOptions = {}) => TestInstance.start(options);

	let instance: TestInstance | undefined;
	let api: FakeGitHubApi;
	beforeEach(async () => {
		api = new FakeGitHubApi();
		await api.start();
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await api.stop();
	});

	/** Boot an Instance whose config file does not exist. */
	async function startWithNoConfig(): Promise<TestInstance> {
		const started = await start({ boot: false });
		await rm(started.configPath);
		await started.boot();
		return started;
	}

	it("starts in setup state with no config: webhooks get 503 and /healthz gets 200 with status setup", async () => {
		instance = await startWithNoConfig();

		const health = await fetch(new URL("/healthz", instance.url));
		const webhook = await instance.sendPullRequest("opened", instance.forge.addPullRequest({ repo: "acme/app", number: 1 }));

		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({ status: "setup" });
		expect(webhook.status).toBe(503);
		expect(setupUrlIn(instance.logs).searchParams.get("token")).toMatch(/^[0-9a-f]{64}$/);
	});

	it("answers 503 to /healthz in setup state when the Rivet engine does not answer", async () => {
		instance = await startWithNoConfig();
		await instance.breakStorage();

		const health = await fetch(new URL("/healthz", instance.url));

		expect(health.status).toBe(503);
		expect(await health.json()).toEqual({ status: "failing" });
	});

	it("logs the setup URL once at start, and keeps the Setup token across a restart until setup ends", async () => {
		instance = await startWithNoConfig();
		const first = setupUrlIn(instance.logs);

		instance.logs.length = 0;
		await instance.restart();
		const second = setupUrlIn(instance.logs);

		expect(second.searchParams.get("token")).toBe(first.searchParams.get("token"));
		expect((await stat(join(instance.dataDir, "setup-token"))).mode & 0o777).toBe(0o600);
	});

	it("answers /setup with no Setup token, or a wrong one, with 403 and no form", async () => {
		instance = await startWithNoConfig();

		for (const query of ["", "?token=", `?token=${"0".repeat(64)}`]) {
			const response = await fetch(new URL(`/setup${query}`, instance.url));
			expect(response.status).toBe(403);
			expect(await response.text()).not.toContain("<form");
		}
	});

	it("sends no-store and no-referrer on each /setup response", async () => {
		instance = await start({ config: (c) => (c.github = { base_url: api.url }) });
		const setupUrl = setupUrlIn(instance.logs);

		for (const path of [`/setup${setupUrl.search}`, "/setup", "/setup/callback?code=c0de&state=not-ours"]) {
			const response = await fetch(new URL(path, instance.url));
			expect(response.headers.get("cache-control"), path).toBe("no-store");
			expect(response.headers.get("referrer-policy"), path).toBe("no-referrer");
		}
	});

	it("refuses a callback with a wrong or missing state and writes nothing", async () => {
		instance = await start({ config: (c) => (c.github = { base_url: api.url }) });
		const configBefore = await readFile(instance.configPath, "utf8");

		for (const query of ["?code=c0de", "?code=c0de&state=not-ours"]) {
			const response = await fetch(new URL(`/setup/callback${query}`, instance.url));
			expect(response.status).toBe(403);
		}

		expect(api.conversions).toEqual([]);
		expect(await readFile(instance.configPath, "utf8")).toBe(configBefore);
		await expect(access(join(instance.dataDir, "github-app"))).rejects.toThrow();
	});

	/** Open the setup page with the logged Setup token, and send the callback that GitHub sends after it creates the app. */
	async function createApp(on: TestInstance): Promise<{ setupUrl: URL; manifest: Record<string, unknown>; response: Response }> {
		const setupUrl = setupUrlIn(on.logs);
		const { action, manifest } = await readSetupPage(new URL(`/setup${setupUrl.search}`, on.url).href);
		const response = await fetch(new URL(`/setup/callback?code=c0de&state=${new URL(action).searchParams.get("state")}`, on.url));
		return { setupUrl, manifest, response };
	}

	/** A `pull_request` webhook signed with the webhook secret of the new app. */
	async function sendSignedByNewApp(on: TestInstance): Promise<number> {
		const payload = pullRequestPayload("closed", on.forge.addPullRequest({ repo: "acme/app", number: 7 }));
		const signature = await signPayload(CONVERSION.webhook_secret, JSON.stringify(payload));
		return (await on.sendWebhook("pull_request", payload, { signature })).status;
	}

	describe.each(["file", "env"] as const)("with the Instance config in a %s", (configIn) => {
		it("creates the app, keeps its keys sealed in the Instance aggregate, and ends setup with no restart", async () => {
			instance = await start({ configIn, env: SIGN_IN_KEY, config: (c) => (c.github = { base_url: api.url }) });
			const configBefore = configIn === "file" ? await readFile(instance.configPath, "utf8") : undefined;

			const { setupUrl, manifest, response } = await createApp(instance);

			expect(manifest).toMatchObject({
				url: instance.url,
				hook_attributes: { url: `${instance.url}/webhooks/github`, active: true },
				redirect_url: `${instance.url}/setup/callback`,
				callback_urls: [`${instance.url}/auth/callback`],
				default_permissions: { contents: "write", pull_requests: "write", checks: "write" },
			});
			expect(response.status).toBe(200);
			const body = await response.text();
			expect(body).toContain("no restart");
			expect(body).toContain(`${CONVERSION.html_url}/installations/new`);
			expect(api.conversions).toEqual(["c0de"]);
			// No key of the app is on the disk, and the Instance config is as it was.
			await expect(access(join(instance.dataDir, "github-app"))).rejects.toThrow();
			await expect(access(join(instance.dataDir, "setup-token"))).rejects.toThrow();
			if (configBefore !== undefined) expect(await readFile(instance.configPath, "utf8")).toBe(configBefore);
			// The running Instance has the app at once: the setup page is gone, and webhooks of the app are taken.
			expect(await (await fetch(new URL("/healthz", instance.url))).json()).toEqual({ status: "ok" });
			expect((await fetch(new URL(`/setup${setupUrl.search}`, instance.url))).status).toBe(404);
			expect(await sendSignedByNewApp(instance)).toBe(202);

			// After a restart, the Instance reads the app from the Instance aggregate, and logs no setup URL.
			instance.logs.length = 0;
			await instance.restart();
			expect(await (await fetch(new URL("/healthz", instance.url))).json()).toEqual({ status: "ok" });
			expect(instance.logs.some((line) => line.includes("/setup?token="))).toBe(false);
			expect(await sendSignedByNewApp(instance)).toBe(202);
		});
	});

	it("keeps the app keys sealed: no key of the app is in the Instance aggregate as plain text", async () => {
		instance = await start({ env: SIGN_IN_KEY, config: (c) => (c.github = { base_url: api.url }) });

		await createApp(instance);

		const stored = JSON.stringify(await instance.instanceState());
		expect(stored).toContain(String(CONVERSION.id));
		for (const secret of [CONVERSION.pem, CONVERSION.webhook_secret, CONVERSION.client_secret]) expect(stored).not.toContain(secret);
	});

	it("asks for the sign-in key before it sends the Operator to GitHub, when the key is not set", async () => {
		instance = await start({ config: (c) => (c.github = { base_url: api.url }) });
		const setupUrl = setupUrlIn(instance.logs);

		const response = await fetch(new URL(`/setup${setupUrl.search}`, instance.url));

		expect(response.status).toBe(503);
		const body = await response.text();
		expect(body).toContain("OPEN_SHIP_SIGN_IN_KEY");
		expect(body).not.toContain("<form");
	});

	it("answers 404 on /setup when a GitHub App is set", async () => {
		instance = await start();

		const response = await fetch(new URL("/setup?token=anything", instance.url));

		expect(response.status).toBe(404);
		expect(instance.logs.some((line) => line.includes("/setup?token="))).toBe(false);
	});
});

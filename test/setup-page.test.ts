import { access, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONVERSION, FakeGitHubApi, readSetupPage } from "./harness/fake-github-api.ts";
import { RUNTIMES, type TestInstanceOptions, TestInstance } from "./harness/test-instance.ts";

/** The setup URL that the Instance logged, with its Setup token. */
function setupUrlIn(logs: readonly string[]): URL {
	const lines = logs.filter((line) => /\/setup\?token=/.test(line));
	expect(lines).toHaveLength(1);
	return new URL(/(http\S+\/setup\?token=\w+)/.exec(lines[0]!)![1]!);
}

describe.each(RUNTIMES)("Setup page on an Instance with no GitHub App (%s runtime)", (runtime) => {
	const start = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime });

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

	it("creates the app, writes the keys and the github keys of a writable config file, and ends setup", async () => {
		instance = await start({ config: (c) => (c.github = { base_url: api.url }) });
		const setupUrl = setupUrlIn(instance.logs);
		const pageUrl = new URL(`/setup${setupUrl.search}`, instance.url);

		const { action, manifest } = await readSetupPage(pageUrl.href);
		expect(manifest).toMatchObject({
			url: instance.url,
			hook_attributes: { url: `${instance.url}/webhooks/github`, active: true },
			redirect_url: `${instance.url}/setup/callback`,
			callback_urls: [`${instance.url}/auth/callback`],
			default_permissions: { contents: "write", pull_requests: "write", checks: "write" },
		});
		const state = new URL(action).searchParams.get("state");
		const response = await fetch(new URL(`/setup/callback?code=c0de&state=${state}`, instance.url));

		expect(response.status).toBe(200);
		const body = await response.text();
		expect(body).toContain("Restart the Instance");
		expect(body).toContain(`${CONVERSION.html_url}/installations/new`);
		expect(api.conversions).toEqual(["c0de"]);
		for (const name of ["private-key.pem", "webhook-secret", "client-secret"]) {
			expect((await stat(join(instance.dataDir, "github-app", name))).mode & 0o777).toBe(0o600);
		}
		expect(await readFile(join(instance.dataDir, "github-app", "private-key.pem"), "utf8")).toBe(CONVERSION.pem);
		expect(parse(await readFile(instance.configPath, "utf8")).github).toEqual({
			base_url: api.url,
			app_id: CONVERSION.id,
			private_key_file: "./data/github-app/private-key.pem",
			webhook_secret_file: "./data/github-app/webhook-secret",
		});
		await expect(access(join(instance.dataDir, "setup-token"))).rejects.toThrow();

		// After the restart, the Instance has a GitHub App and the setup page is gone.
		await instance.restart();
		expect((await fetch(new URL(`/setup${setupUrl.search}`, instance.url))).status).toBe(404);
		expect(await (await fetch(new URL("/healthz", instance.url))).json()).toEqual({ status: "ok" });
	});

	it("with OPEN_SHIP_CONFIG_YAML, writes the key files and no config file, and after a restart uses the app from the data folder", async () => {
		instance = await start({ configIn: "env", config: (c) => (c.github = { base_url: api.url }) });
		const setupUrl = setupUrlIn(instance.logs);
		const { action } = await readSetupPage(new URL(`/setup${setupUrl.search}`, instance.url).href);

		const response = await fetch(new URL(`/setup/callback?code=c0de&state=${new URL(action).searchParams.get("state")}`, instance.url));

		expect(response.status).toBe(200);
		const body = await response.text();
		const keyFile = join(instance.dataDir, "github-app", "private-key.pem");
		expect(body).toContain("Restart (redeploy) the Instance");
		expect(body).not.toContain("app_id");
		expect(instance.logs.at(-1)).toContain("Restart (redeploy) the Instance");
		expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
		await expect(access(instance.configPath)).rejects.toThrow();
		await expect(access(join(instance.dataDir, "setup-token"))).rejects.toThrow();

		// OPEN_SHIP_CONFIG_YAML did not change, and the Instance starts with the app that setup wrote to the data folder.
		await instance.restart();
		expect((await fetch(new URL(`/setup${setupUrl.search}`, instance.url))).status).toBe(404);
		expect(await (await fetch(new URL("/healthz", instance.url))).json()).toEqual({ status: "ok" });
	});

	it("answers 404 on /setup when a GitHub App is set", async () => {
		instance = await start();

		const response = await fetch(new URL("/setup?token=anything", instance.url));

		expect(response.status).toBe(404);
		expect(instance.logs.some((line) => line.includes("/setup?token="))).toBe(false);
	});
});

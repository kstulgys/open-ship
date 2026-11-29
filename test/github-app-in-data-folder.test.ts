import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeAppKeys } from "../src/forge/setup.ts";
import { loadInstanceConfig } from "../src/instance-config/instance-config.ts";
import { CONVERSION } from "./harness/fake-github-api.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";

/** An Instance config with no `github.app_id`, and a data folder with the app that setup wrote. */
async function startWithAppInDataFolder(
	options: { config?: (c: ConfigObject) => void; configIn?: "file" | "env"; boot?: boolean } = {},
): Promise<TestInstance> {
	const instance = await TestInstance.start({
		configIn: options.configIn,
		boot: false,
		config: (c) => {
			delete c.github;
			options.config?.(c);
		},
	});
	await writeAppKeys(instance.dataDir, CONVERSION);
	if (options.boot !== false) await instance.boot();
	return instance;
}

describe("GitHub App in the data folder", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("gives the github keys that the Instance config does not set, and keeps the ones it sets", async () => {
		instance = await startWithAppInDataFolder({ boot: false, config: (c) => (c.github = { base_url: "https://ghe.example.com/api/v3" }) });

		const config = await loadInstanceConfig(instance.configPath, instance.env);

		expect(config.github).toEqual({
			appId: String(CONVERSION.id),
			privateKey: CONVERSION.pem,
			webhookSecret: CONVERSION.webhook_secret,
			baseUrl: "https://ghe.example.com/api/v3",
			savedIn: join(instance.dataDir, "github-app"),
		});
	});

	it("is not used when the Instance config sets github.app_id", async () => {
		instance = await startWithAppInDataFolder({ boot: false, config: (c) => (c.github = TestInstance.defaultConfig().github) });

		const config = await loadInstanceConfig(instance.configPath, instance.env);

		expect(config.github).toMatchObject({ appId: "1", privateKey: "unused-in-tests" });
		expect(config.github.savedIn).toBeUndefined();
	});

	it("gives the dashboard client ID and client secret that the dashboard block does not set", async () => {
		instance = await startWithAppInDataFolder({ boot: false, config: (c) => (c.dashboard = { organization: "acme" }) });

		const config = await loadInstanceConfig(instance.configPath, instance.env);

		expect(config.dashboard?.signIn).toEqual({
			kind: "github",
			organization: "acme",
			clientId: CONVERSION.client_id,
			clientSecret: CONVERSION.client_secret,
		});
	});

	it("gives no dashboard client keys to a dashboard with proxy sign-in", async () => {
		instance = await startWithAppInDataFolder({
			boot: false,
			config: (c) => (c.dashboard = { sign_in: "proxy", proxy_secret_env: "OPEN_SHIP_PROXY_SECRET" }),
		});

		const config = await loadInstanceConfig(instance.configPath, { ...instance.env, OPEN_SHIP_PROXY_SECRET: "proxy-secret" });

		expect(config.dashboard?.signIn).toEqual({ kind: "proxy", secret: "proxy-secret" });
	});

	it("starts the Instance from OPEN_SHIP_CONFIG_YAML with no github keys, and check-config names the folder", async () => {
		instance = await startWithAppInDataFolder({ configIn: "env" });
		instance.lens.reply(fauxAssistantMessage("OK"));

		const health = await (await fetch(new URL("/healthz", instance.url))).json();
		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(health).toEqual({ status: "ok" });
		expect(output.stdout).toContain(`GitHub App ${CONVERSION.id} from ${join(instance.dataDir, "github-app")}, where setup wrote it\n`);
		expect(output.code).toBe(0);
	});

	it("is not used when a key file is missing: the Instance waits for setup", async () => {
		instance = await startWithAppInDataFolder({ boot: false });
		await rm(join(instance.dataDir, "github-app", "webhook-secret"));

		await instance.boot();

		expect(await (await fetch(new URL("/healthz", instance.url))).json()).toEqual({ status: "setup" });
	});
});

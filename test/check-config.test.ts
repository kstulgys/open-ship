import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { DASHBOARD_ENV, withDashboard } from "./harness/dashboard.ts";
import { TestInstance } from "./harness/test-instance.ts";


const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };

describe("check-config", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("reports each Credential as working or failing, with the provider error", async () => {
		instance = await TestInstance.start({
			boot: false,
			config: (c) => {
				c.credentials.broken = { type: "api_key", env: "BROKEN_API_KEY" };
				c.credentials.sub = { type: "subscription", provider: "scripted-sub" };
				c.model_roles.verifier = { provider: "scripted-verifier", model: "scripted", credential: "broken" };
				c.model_roles.steward = { provider: "scripted-sub", model: "scripted", credential: "sub" };
			},
			env: { ...SIGN_IN_KEY, BROKEN_API_KEY: "revoked" },
		});
		await instance.login("scripted-sub");
		instance.lens.reply(fauxAssistantMessage("OK"));
		instance.verifier.reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 invalid x-api-key" }));
		instance.subscription.reply(fauxAssistantMessage("OK"));

		const report = await instance.checkConfig();

		expect(report).toEqual([
			{ credential: "scripted", type: "api_key", status: "working", model: "scripted-lens/scripted" },
			{
				credential: "broken",
				type: "api_key",
				status: "failing",
				model: "scripted-verifier/scripted",
				error: "401 invalid x-api-key",
			},
			{ credential: "sub", type: "subscription", status: "working", model: "scripted-sub/scripted" },
		]);
		expect(instance.lens.calls).toBe(1);
		expect(instance.verifier.calls).toBe(1);
		expect(instance.subscription.accessTokens).toEqual(["access-code-1"]);
	});

	it("reports a Subscription sign-in whose refresh fails as failing", async () => {
		instance = await TestInstance.start({
			boot: false,
			config: (c) => {
				c.credentials.sub = { type: "subscription", provider: "scripted-sub" };
				c.model_roles.lens = { provider: "scripted-sub", model: "scripted", credential: "sub" };
				delete c.credentials.scripted;
				for (const role of ["verifier", "steward", "classifier"]) delete c.model_roles[role];
			},
			env: SIGN_IN_KEY,
		});
		instance.subscription.signInLifetimeMs = -1_000;
		await instance.login("scripted-sub");
		instance.subscription.refreshError = "invalid_grant: refresh token revoked";

		const report = await instance.checkConfig();

		expect(report).toEqual([
			{
				credential: "sub",
				type: "subscription",
				status: "failing",
				model: "scripted-sub/scripted",
				error: expect.stringContaining("invalid_grant: refresh token revoked"),
			},
		]);
	});

	it("says which Model role each Agent uses, with the fallback of a role that is not mapped", async () => {
		instance = await TestInstance.start({
			boot: false,
			config: (c) => {
				for (const role of ["verifier", "steward", "classifier"]) delete c.model_roles[role];
			},
		});
		instance.lens.reply(fauxAssistantMessage("OK"));

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("Review Lenses use Model role lens\n");
		expect(output.stdout).toContain("Review verification uses Model role lens (no verifier role)\n");
		expect(output.stdout).toContain("Deep Review verification uses Model role lens (no deep_verifier role)\n");
		expect(output.stdout).toContain("Steward uses Model role lens (no steward role)\n");
	});

	it("says that the Steward uses the steward role when the Instance config maps it", async () => {
		instance = await TestInstance.start({ boot: false });
		instance.lens.reply(fauxAssistantMessage("OK"));

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("Review verification uses Model role verifier\n");
		expect(output.stdout).toContain("Steward uses Model role steward\n");
	});

	it("makes no test call on a Credential under fallback: none, because it pays for nothing", async () => {
		instance = await TestInstance.start({
			boot: false,
			config: (c) => {
				withDashboard(c);
				c.personal_sign_ins = { fallback: "none" };
				c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
				c.credentials.spare = { type: "api_key", env: "SPARE_API_KEY" };
			},
			env: { ...DASHBOARD_ENV, ...SIGN_IN_KEY, SPARE_API_KEY: "spare" },
		});

		const report = await instance.checkConfig();

		expect(report).toEqual([
			{ credential: "scripted", type: "api_key", status: "not-tested" },
			{ credential: "spare", type: "api_key", status: "unused" },
		]);
		expect(instance.lens.calls).toBe(0);
	});

	it("reports a Credential that no Model role names as unused, without a call", async () => {
		instance = await TestInstance.start({
			boot: false,
			config: (c) => (c.credentials.spare = { type: "api_key", env: "SPARE_API_KEY" }),
			env: { SPARE_API_KEY: "spare" },
		});
		instance.lens.reply(fauxAssistantMessage("OK"));

		const report = await instance.checkConfig();

		expect(report).toContainEqual({ credential: "spare", type: "api_key", status: "unused" });
	});

	it("says that the local Sandbox backend does not run on an Instance stack", async () => {
		instance = await TestInstance.start({ boot: false, config: (c) => (c.sandbox = { backend: "local", allow_unsafe_local: true }) });
		instance.lens.reply(fauxAssistantMessage("OK"));

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output.stdout + output.stderr).toContain("WARNING: The local backend does not run on an Instance stack.");
		expect(output.stdout + output.stderr).toContain("use docker (on the Docker host), sprites, e2b or remote");
	});
});

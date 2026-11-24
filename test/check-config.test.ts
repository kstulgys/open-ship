import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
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
});

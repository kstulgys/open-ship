import { readdir } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";

const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };

/** Map the lens role to the scripted model behind a Subscription sign-in. */
function lensOnSubscription(c: ConfigObject): void {
	c.credentials.sub = { type: "subscription", provider: "scripted-sub" };
	c.model_roles.lens = { provider: "scripted-sub", model: "scripted", credential: "sub" };
}

describe("Subscription sign-in", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("login stores a Subscription sign-in that a Model role can name", async () => {
		instance = await TestInstance.start({ boot: false, config: lensOnSubscription, env: SIGN_IN_KEY });
		const { urls } = await instance.login("scripted-sub", "pasted-code");
		await instance.boot();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 1 });
		instance.subscription.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "Starts at 1." }]);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(urls).toEqual(["https://login.example/scripted-sub"]);
		expect(instance.subscription.accessTokens).toEqual(["access-pasted-code"]);
		expect(instance.forge.reviews("acme/app", 1)[0]!.comments).toEqual([
			{ path: "src/sum.ts", line: 2, body: expect.stringContaining("Starts at 1.") },
		]);
	});

	it("keeps the Subscription sign-in sealed in the Instance aggregate, where every node reads it, and not on the data volume", async () => {
		instance = await TestInstance.start({ config: lensOnSubscription, env: SIGN_IN_KEY });
		await instance.login("scripted-sub", "secret-code");

		const state = (await instance.instanceState()) as { subscriptionSignIns?: { revision: number; sealed?: unknown } };
		expect(state.subscriptionSignIns?.revision).toBe(1);
		expect(state.subscriptionSignIns?.sealed).toBeDefined();
		expect(JSON.stringify(state)).not.toContain("secret-code");
		const files = await readdir(instance.dataDir, { recursive: true }).catch(() => [] as string[]);
		expect(files.filter((name) => name.endsWith("sign-ins.enc"))).toEqual([]);
	});

	it("refuses to start without the key and names the missing variable", async () => {
		instance = await TestInstance.start({ boot: false, config: lensOnSubscription, env: SIGN_IN_KEY });
		await instance.login("scripted-sub");
		instance.env.OPEN_SHIP_SIGN_IN_KEY = undefined;

		await expect(instance.boot()).rejects.toThrow(
			"sign_in_key_env: the environment variable OPEN_SHIP_SIGN_IN_KEY is not set",
		);
	});

	it("reads the key from the variable that sign_in_key_env names", async () => {
		instance = await TestInstance.start({
			boot: false,
			config: (c) => {
				lensOnSubscription(c);
				c.sign_in_key_env = "MY_SIGN_IN_KEY";
			},
			env: { MY_SIGN_IN_KEY: "another passphrase" },
		});
		await instance.login("scripted-sub");
		instance.env.MY_SIGN_IN_KEY = undefined;

		await expect(instance.boot()).rejects.toThrow("sign_in_key_env: the environment variable MY_SIGN_IN_KEY is not set");
	});

	// A node of an Instance stack cannot read the Instance aggregate before it starts, so these checks are in check-config.
	it("check-config names a key that cannot decrypt the Subscription sign-ins", async () => {
		instance = await TestInstance.start({ boot: false, config: lensOnSubscription, env: SIGN_IN_KEY });
		await instance.login("scripted-sub");
		instance.env.OPEN_SHIP_SIGN_IN_KEY = "a different passphrase";

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output.code).toBe(1);
		expect(output.stderr).toContain(
			"sign_in_key_env: the key in OPEN_SHIP_SIGN_IN_KEY cannot decrypt the Subscription sign-ins in the Instance aggregate",
		);
	});

	it("check-config names a credential whose Subscription sign-in login has not stored", async () => {
		instance = await TestInstance.start({ config: lensOnSubscription, env: SIGN_IN_KEY });

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output.code).toBe(1);
		expect(output.stderr).toContain('credentials.sub: no Subscription sign-in is stored for provider scripted-sub; run "open-ship login scripted-sub"');
	});

	it("refuses a Model role whose provider differs from its Subscription sign-in", async () => {
		await expect(
			TestInstance.start({
				config: (c) => {
					lensOnSubscription(c);
					c.model_roles.lens.provider = "scripted-lens";
				},
				env: SIGN_IN_KEY,
			}),
		).rejects.toThrow("model_roles.lens.credential: is a Subscription sign-in for provider scripted-sub, not scripted-lens");
	});

	it("refreshes an expired access token before a model call", async () => {
		instance = await TestInstance.start({ boot: false, config: lensOnSubscription, env: SIGN_IN_KEY });
		instance.subscription.signInLifetimeMs = -1_000;
		await instance.login("scripted-sub");
		await instance.boot();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 1 });
		instance.subscription.replyWithFindings([]);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(instance.subscription.refreshes).toBe(1);
		expect(instance.subscription.accessTokens).toEqual(["access-refreshed-1"]);
	});

	it("refreshes once when two Runs need a refresh at the same time, and keeps the store readable", async () => {
		instance = await TestInstance.start({ boot: false, config: lensOnSubscription, env: SIGN_IN_KEY });
		instance.subscription.signInLifetimeMs = -1_000;
		await instance.login("scripted-sub");
		await instance.boot();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const first = instance.forge.addPullRequest({ repo: "acme/app", number: 1 });
		const second = instance.forge.addPullRequest({ repo: "acme/app", number: 2 });
		instance.subscription.replyWithFindings([]);
		instance.subscription.replyWithFindings([]);

		await Promise.all([instance.sendPullRequest("opened", first), instance.sendPullRequest("opened", second)]);
		await Promise.all([instance.reviewCompleted(first), instance.reviewCompleted(second)]);

		expect(instance.subscription.refreshes).toBe(1);
		expect(instance.subscription.accessTokens).toEqual(["access-refreshed-1", "access-refreshed-1"]);

		await instance.restart();
		const third = instance.forge.addPullRequest({ repo: "acme/app", number: 3 });
		instance.subscription.replyWithFindings([]);
		await instance.sendPullRequest("opened", third);
		await instance.reviewCompleted(third);

		expect(instance.subscription.refreshes).toBe(1);
		expect(instance.subscription.accessTokens.at(-1)).toBe("access-refreshed-1");
	});

	it("refuses login for a provider that has no Subscription sign-in", async () => {
		instance = await TestInstance.start({ env: SIGN_IN_KEY });

		await expect(instance.login("scripted-lens")).rejects.toThrow(
			"Provider scripted-lens has no Subscription sign-in. Use an api_key credential for it.",
		);
	});
});

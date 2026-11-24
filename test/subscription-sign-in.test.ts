import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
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
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 1 });
		instance.subscription.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "Starts at 1." }]);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(urls).toEqual(["https://login.example/scripted-sub"]);
		expect(instance.subscription.accessTokens).toEqual(["access-pasted-code"]);
		expect(instance.forge.reviews("acme/app", 1)[0]!.comments).toEqual([
			{ path: "src/sum.ts", line: 2, body: "Starts at 1." },
		]);
	});
});

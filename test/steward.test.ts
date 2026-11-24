import { afterEach, describe, expect, it } from "vitest";
import { TestInstance } from "./harness/test-instance.ts";

describe("Steward refuses pull requests that outside text could steer", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const cases = [
		{ name: "a fork pull request", pr: { headRepo: "stranger/app" }, tip: /fork/i },
		{ name: "a pull request that a bot opened", pr: { author: "dependabot[bot]", authorType: "Bot" as const }, tip: /bot/i },
		{ name: "a pull request whose author has no write access", pr: { author: "newcomer" }, tip: /write access/i },
	];

	for (const c of cases) {
		it(`posts a tip comment and starts no Steward session for ${c.name}`, async () => {
			instance = await TestInstance.start();
			instance.forge.setPermission("acme/app", "newcomer", "read");
			const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 21, ...c.pr });
			instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "1 test failed" });

			const response = await instance.sendComment(pr, "@open-ship steward", { author: "maintainer" });
			expect(response.status).toBe(202);
			await instance.forge.waitFor((f) => f.comments("acme/app", 21).length > 0);
			await new Promise((resolve) => setTimeout(resolve, 300));

			const comments = instance.forge.comments("acme/app", 21);
			expect(comments).toHaveLength(1);
			expect(comments[0]!.body).toMatch(c.tip);
			expect(instance.steward.calls).toBe(0);
		});
	}

	it("posts the tip once when GitHub delivers the same comment twice", async () => {
		instance = await TestInstance.start();
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 22, headRepo: "stranger/app" });
		await instance.sendComment(pr, "@open-ship steward", { author: "maintainer", deliveryId: "same-delivery" });
		await instance.sendComment(pr, "@open-ship steward", { author: "maintainer", deliveryId: "same-delivery" });
		expect(instance.forge.comments("acme/app", 22)).toHaveLength(1);
	});

	it("ignores a Steward Command from a user without write access", async () => {
		instance = await TestInstance.start();
		instance.forge.setPermission("acme/app", "drive-by", "read");
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 23, headRepo: "stranger/app" });
		await instance.sendComment(pr, "@open-ship steward", { author: "drive-by" });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(instance.forge.comments("acme/app", 23)).toHaveLength(0);
	});
});

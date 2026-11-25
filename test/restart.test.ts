import { afterEach, describe, expect, it } from "vitest";
import { TestInstance } from "./harness/test-instance.ts";

describe("Restart during a Review", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("finishes a Review cut off while the Lens works, with one Check and one review", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 11 });
		const lens = instance.lens.hold();
		await instance.sendPullRequest("opened", pr);
		await lens.reached;

		await instance.stop();
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await instance.boot();
		await instance.reviewCompleted(pr);

		expect(instance.forge.checks("acme/app")).toMatchObject([
			{ name: "Open Ship Review", headSha: pr.headSha, status: "completed", conclusion: "neutral" },
		]);
		const reviews = instance.forge.reviews("acme/app", 11);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	});

	it("does not post the review twice when the Instance stops right after posting it", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 12 });
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		const posting = instance.forge.holdNext("postReview");
		await instance.sendPullRequest("opened", pr);
		await posting.reached;

		const stopped = instance.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		posting.release();
		await stopped;
		await instance.boot();
		await instance.reviewCompleted(pr);

		expect(instance.forge.checks("acme/app")).toMatchObject([{ status: "completed", conclusion: "neutral" }]);
		expect(instance.forge.reviews("acme/app", 12)).toHaveLength(1);
	});

	it("does not create a second Check when the Instance stops right after creating it", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 13 });
		instance.lens.replyWithFindings([]);
		const creating = instance.forge.holdNext("createCheck");
		await instance.sendPullRequest("opened", pr);
		await creating.reached;

		const stopped = instance.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		creating.release();
		await stopped;
		await instance.boot();
		await instance.reviewCompleted(pr);

		expect(instance.forge.checks("acme/app")).toHaveLength(1);
		expect(instance.forge.reviews("acme/app", 13)).toHaveLength(1);
	});
});
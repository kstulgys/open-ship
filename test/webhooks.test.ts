import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { RUNTIMES, TestInstance } from "./harness/test-instance.ts";
import { pullRequestPayload } from "./harness/webhooks.ts";

describe("Webhook deliveries", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** Open a pull request on acme/app and wait for its Review: every delivery sent before it has been handled. */
	async function sentinelReview(t: TestInstance, number: number): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: "acme/app", number });
		t.lens.replyWithFindings([]);
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		return pr;
	}

	it("refuses a delivery with a bad signature and starts no Run", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 1 });

		const forged = await instance.sendPullRequest("opened", pr, { signature: "sha256=" + "0".repeat(64) });
		const unsigned = await instance.sendWebhook("pull_request", pullRequestPayload("opened", pr), { signature: "" });

		expect(forged.status).toBe(401);
		expect(unsigned.status).toBe(401);
		const sentinel = await sentinelReview(instance, 2);
		expect(instance.forge.checks().map((c) => c.headSha)).toEqual([sentinel.headSha]);
		expect(instance.lens.calls).toBe(1);
	});

	it("starts no Run for a pull request on a Repo that is not connected", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		instance.forge.setRepoConfig("someone/else", { review: { trigger: "once" } });
		const other = instance.forge.addPullRequest({ repo: "someone/else", number: 5 });

		const response = await instance.sendPullRequest("opened", other);

		expect(response.status).toBe(202);
		await sentinelReview(instance, 6);
		expect(instance.forge.checks("someone/else")).toEqual([]);
		expect(instance.forge.reviews("someone/else")).toEqual([]);
		expect(instance.lens.calls).toBe(1);
	});

	it("starts one Run when the same delivery arrives twice", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 9 });
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "Starts at 1." }]);

		const [first, second] = await Promise.all([
			instance.sendPullRequest("opened", pr, { deliveryId: "same-delivery" }),
			instance.sendPullRequest("opened", pr, { deliveryId: "same-delivery" }),
		]);
		await instance.reviewCompleted(pr);
		const again = await instance.sendPullRequest("opened", pr, { deliveryId: "same-delivery" });
		await sentinelReview(instance, 10);

		expect([first.status, second.status, again.status]).toEqual([202, 202, 202]);
		expect(instance.forge.checks("acme/app").filter((c) => c.headSha === pr.headSha)).toHaveLength(1);
		expect(instance.forge.reviews("acme/app", 9)).toHaveLength(1);
		expect(instance.lens.calls).toBe(2);
	});

	it("forgets a delivery after the redelivery window, and still ignores a redelivery inside it", async () => {
		instance = await TestInstance.start();
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 21 });
		await instance.sendComment(pr, "@open-ship review", { deliveryId: "old-delivery" });
		await instance.reviewCompleted(pr);
		const reviews = () => instance!.forge.reviews("acme/app", 21).length;
		expect(reviews()).toBe(1);

		instance.clock.advance(29 * DAY);
		await instance.restart();
		await instance.sendComment(pr, "@open-ship review", { deliveryId: "old-delivery" });
		await instance.settle();
		expect(reviews()).toBe(1);

		instance.clock.advance(2 * DAY);
		const spend = instance.spend.total();
		await instance.restart();
		expect(instance.spend.total()).toEqual(spend);
		await instance.sendComment(pr, "@open-ship review", { deliveryId: "old-delivery" });
		await instance.settle();
		expect(reviews()).toBe(2);
	});

	it("forgets each old day of deliveries, also when the clock moved back between them", async () => {
		instance = await TestInstance.start();
		const newer = instance.forge.addPullRequest({ repo: "acme/app", number: 23 });
		const older = instance.forge.addPullRequest({ repo: "acme/app", number: 24 });
		await instance.sendComment(newer, "@open-ship review", { deliveryId: "newer-delivery" });
		await instance.reviewCompleted(newer);
		// The clock moves back two days: the day of this delivery comes after a later day in the list.
		instance.clock.advance(-2 * DAY);
		await instance.sendComment(older, "@open-ship review", { deliveryId: "older-delivery" });
		await instance.reviewCompleted(older);

		// 31 days after the older delivery, 29 days after the newer one.
		instance.clock.advance(2 * DAY + 29 * DAY);
		await instance.restart();
		await instance.sendComment(older, "@open-ship review", { deliveryId: "older-delivery" });
		await instance.sendComment(newer, "@open-ship review", { deliveryId: "newer-delivery" });
		await instance.settle();

		expect(instance.forge.reviews("acme/app", 24)).toHaveLength(2);
		expect(instance.forge.reviews("acme/app", 23)).toHaveLength(1);
	});

	it("forgets old deliveries on a daily timer while the Instance runs", async () => {
		instance = await TestInstance.start();
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 22 });
		await instance.sendComment(pr, "@open-ship review", { deliveryId: "old-delivery" });
		await instance.reviewCompleted(pr);

		instance.clock.advance(32 * DAY);
		await instance.settle();
		await instance.sendComment(pr, "@open-ship review", { deliveryId: "old-delivery" });
		await instance.settle();
		expect(instance.forge.reviews("acme/app", 22)).toHaveLength(2);
	});
});

describe.each(RUNTIMES)("Webhook signatures (%s runtime)", (runtime) => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("answers 401 to a delivery with a bad signature or none, and 202 to a signed one", async () => {
		instance = await TestInstance.start({ runtime });
		// A Repo that the Instance does not serve: the signed delivery starts no Run on either runtime.
		const pr = instance.forge.addPullRequest({ repo: "someone/else", number: 1 });

		const forged = await instance.sendPullRequest("opened", pr, { signature: "sha256=" + "0".repeat(64) });
		const unsigned = await instance.sendWebhook("pull_request", pullRequestPayload("opened", pr), { signature: "" });
		const signed = await instance.sendPullRequest("opened", pr);

		expect([forged.status, unsigned.status, signed.status]).toEqual([401, 401, 202]);
		expect(instance.forge.checks()).toEqual([]);
	});
});

const DAY = 24 * 60 * 60 * 1000;
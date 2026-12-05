import { afterEach, describe, expect, it } from "vitest";
import { type FakePullRequest, forgeHttpError } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";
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

	it("dispatches a delivery after a stop cut its dispatch off", async () => {
		instance = await TestInstance.start();
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 31 });
		// The reply to the Command lands, and the stop comes before the reaction.
		const held = instance.forge.holdNext("postComment");
		const sent = instance.sendComment(pr, "@open-ship approvals resolve nonsense");
		await held.reached;

		await instance.restart();
		const { status, commentId } = await sent;
		await instance.forge.waitFor((f) => f.reactions("acme/app", commentId).length > 0);

		expect(status).toBe(202);
		expect(instance.forge.reactions("acme/app", commentId)).toEqual(["confused"]);
		expect(instance.forge.comments("acme/app", 31).filter((c) => /did not resolve any Finding/.test(c.body))).toHaveLength(1);
	});

	it("dispatches a delivery again after its dispatch failed, and only once", async () => {
		instance = await TestInstance.start();
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 32 });
		// The Forge does not answer the reply to the Command once: the dispatch fails.
		instance.forge.failNext("postComment", forgeHttpError(502, "Bad Gateway"));
		const { status, commentId } = await instance.sendComment(pr, "@open-ship approvals resolve nonsense");
		const replies = () => instance!.forge.comments("acme/app", 32).filter((c) => /did not resolve any Finding/.test(c.body));
		expect(replies()).toEqual([]);
		expect(instance.forge.reactions("acme/app", commentId)).toEqual([]);

		instance.clock.advance(MINUTE);
		await instance.forge.waitFor((f) => f.reactions("acme/app", commentId).length > 0);
		instance.clock.advance(DAY);
		await instance.restart();
		await instance.settle();

		expect(status).toBe(202);
		expect(instance.forge.reactions("acme/app", commentId)).toEqual(["confused"]);
		expect(replies()).toHaveLength(1);
	});

	// The platform keeps the receipt of each delivery ID for the redelivery window: 30 days on Rivet (`rivetProgram`).
	// The in-memory platform of the harness keeps it with no end, so no test here sees the end of the window.
	it("ignores a redelivery inside the redelivery window, also after a restart", async () => {
		instance = await TestInstance.start();
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 21 });
		await instance.sendComment(pr, "@open-ship review", { deliveryId: "old-delivery" });
		await instance.reviewCompleted(pr);
		const reviews = () => instance!.forge.reviews("acme/app", 21).length;
		expect(reviews()).toBe(1);

		instance.clock.advance(29 * DAY);
		const spend = instance.spend.total();
		await instance.restart();
		expect(instance.spend.total()).toEqual(spend);
		const again = await instance.sendComment(pr, "@open-ship review", { deliveryId: "old-delivery" });
		await instance.settle();

		expect(again.status).toBe(202);
		expect(reviews()).toBe(1);
	});
});

describe("Webhook signatures", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("answers 401 to a delivery with a bad signature or none, and 202 to a signed one", async () => {
		instance = await TestInstance.start();
		// A Repo that the Instance does not serve: the signed delivery starts no Run.
		const pr = instance.forge.addPullRequest({ repo: "someone/else", number: 1 });

		const forged = await instance.sendPullRequest("opened", pr, { signature: "sha256=" + "0".repeat(64) });
		const unsigned = await instance.sendWebhook("pull_request", pullRequestPayload("opened", pr), { signature: "" });
		const signed = await instance.sendPullRequest("opened", pr);

		expect([forged.status, unsigned.status, signed.status]).toEqual([401, 401, 202]);
		expect(instance.forge.checks()).toEqual([]);
	});
});

const MINUTE = 60 * 1000;
const DAY = 24 * MINUTE * 60;
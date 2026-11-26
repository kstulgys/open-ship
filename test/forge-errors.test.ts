import { afterEach, describe, expect, it } from "vitest";
import { forgeHttpError } from "./harness/fake-forge.ts";
import { rule } from "./harness/approvals.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";

describe("A Forge error during a Run", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("retries a transient error, and the Review completes its Check", async () => {
		const t = (instance = await TestInstance.start());
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		t.forge.failNext("postReview", forgeHttpError(502, "Server Error"));

		await t.sendComment(pr, "@open-ship review");
		await t.reviewCompleted(pr);

		const check = t.forge.checks(REPO).find((c) => c.name === "Open Ship Review");
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check?.output?.title).not.toMatch(/did not finish/);
		expect(t.forge.reviews(REPO, 1)).toHaveLength(1);
	});

	it("completes the Review Check with a title that names a permanent error", async () => {
		const t = (instance = await TestInstance.start());
		const pr = t.forge.addPullRequest({ repo: REPO, number: 2 });
		t.forge.failNext("postReview", forgeHttpError(422, "Unprocessable Entity"));

		await t.sendComment(pr, "@open-ship review");
		await t.reviewCompleted(pr);

		const check = t.forge.checks(REPO).find((c) => c.name === "Open Ship Review");
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check?.output?.title).toBe("Review did not finish: 422 Unprocessable Entity");
		expect(check?.output?.summary).toMatch(/@open-ship review/);
		expect(t.forge.reviews(REPO, 2)).toEqual([]);
	});

	it("completes the Review Check when a transient error does not pass", async () => {
		const t = (instance = await TestInstance.start());
		const pr = t.forge.addPullRequest({ repo: REPO, number: 3 });
		t.forge.failNext("postReview", forgeHttpError(503, "Service Unavailable"), 10);

		await t.sendComment(pr, "@open-ship review");
		// The retries wait on the Instance clock.
		const ticking = setInterval(() => t.clock.advance(60_000), 20);
		try {
			await t.reviewCompleted(pr);
		} finally {
			clearInterval(ticking);
		}

		const check = t.forge.checks(REPO).find((c) => c.name === "Open Ship Review");
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check?.output?.title).toBe("Review did not finish: 503 Service Unavailable");
	});

	it("fails the Approvals Check in Enforce mode with a title that names the error", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 4 });
		t.forge.failNext("postApproval", forgeHttpError(422, "Unprocessable Entity"));

		await t.sendPullRequest("opened", pr);
		const check = await t.approvalsCheck(pr);

		expect(check).toMatchObject({ status: "completed", conclusion: "failure" });
		expect(check.output?.title).toBe("Approvals did not finish: 422 Unprocessable Entity");
		expect(t.forge.approvals(REPO, 4)).toEqual([]);
	});
});

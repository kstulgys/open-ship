import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rule } from "./harness/approvals.ts";
import { type FakePullRequest, forgeHttpError, OPEN_SHIP_LOGIN } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";
import { pullRequestReviewPayload } from "./harness/webhooks.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const HELD = "Open Ship's approval still stands; dismiss it";
const REFUSED = forgeHttpError(422, "Can not dismiss a review on this pull request");

describe.each(RUNTIMES)("A refused dismissal of Open Ship's approval (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(mode: "enforce" | "observe"): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, { version: 1, mode, rules: [rule("Two people", ["**"], "approves", 2)] });
		return t;
	}

	/** Open a pull request that Open Ship approves, then push a commit while GitHub refuses each dismissal. */
	async function approvedThenPushed(t: TestInstance, number: number): Promise<{ pr: FakePullRequest; pushed: FakePullRequest; reviewId: number }> {
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		await t.sendPullRequest("opened", pr);
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");
		const [approval] = t.forge.approvals(REPO, number);
		t.forge.failNext("dismissReview", REFUSED);
		const pushed = t.forge.push(pr, { headSha: `pushed${number}`.padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);
		return { pr, pushed, reviewId: approval!.id };
	}

	it("holds the Check with a title that asks a person to dismiss the approval, and names the review", async () => {
		const t = await start("enforce");
		const { pr, pushed, reviewId } = await approvedThenPushed(t, 1);

		const check = await t.approvalsCheck(pushed, HELD);

		expect(check.status).toBe("in_progress");
		expect(check.conclusion).toBeFalsy();
		expect(check.output?.summary).toContain(`review ${reviewId}`);
		expect(check.output?.summary).toContain(pr.headSha.slice(0, 7));
		expect(t.forge.approvals(REPO, 1)).toMatchObject([{ id: reviewId, state: "approved", commitId: pr.headSha }]);
	});

	it("evaluates again when a person dismisses the review, and completes the Check from the Policy result", async () => {
		const t = await start("enforce");
		const { pushed, reviewId } = await approvedThenPushed(t, 2);
		await t.approvalsCheck(pushed, HELD);

		const ref = { repo: { owner: "acme", name: "app" }, number: 2 };
		await t.forge.dismissReview(ref, reviewId, "Stale approval");
		const [approval] = t.forge.approvals(REPO, 2);
		await t.sendWebhook(
			"pull_request_review",
			pullRequestReviewPayload("dismissed", pushed, { id: reviewId, author: OPEN_SHIP_LOGIN, authorType: "Bot", state: "dismissed", commitId: approval!.commitId }),
		);

		const check = await t.approvalsCheck(pushed, "Waiting on human review from any person (1/2)");
		expect(check.status).toBe("in_progress");
		expect(t.forge.approvals(REPO, 2)).toMatchObject([{ id: reviewId, state: "dismissed", dismissMessage: "Stale approval" }]);
	});

	it("tries the dismissal again at the next evaluation, and completes the Check when GitHub accepts it", async () => {
		const t = await start("enforce");
		const { pushed, reviewId } = await approvedThenPushed(t, 3);
		await t.approvalsCheck(pushed, HELD);

		await t.sendReview(pushed, { author: "maintainer", state: "approved" });
		await t.sendReview(pushed, { author: "reviewer", state: "approved" });

		const check = await t.approvalsCheck(pushed, "Passed and approved by Open Ship");
		expect(check.conclusion).toBe("success");
		const [first, second] = t.forge.approvals(REPO, 3);
		expect(first).toMatchObject({ id: reviewId, state: "dismissed" });
		expect(first!.dismissMessage).toMatch(/new commit/);
		expect(second).toMatchObject({ state: "approved", commitId: pushed.headSha });
	});

	it("holds the Check of a pull request that is Withheld, when GitHub refuses to dismiss its approval", async () => {
		const t = await start("enforce");
		const shared = "shared".padEnd(40, "0");
		const first = t.forge.addPullRequest({ repo: REPO, number: 5, headSha: shared, headRef: "one" });
		await t.sendPullRequest("opened", first);
		await t.sendReview(first, { author: "maintainer", state: "approved" });
		await t.sendReview(first, { author: "reviewer", state: "approved" });
		await t.approvalsCheck(first, "Passed and approved by Open Ship");
		const [approval] = t.forge.approvals(REPO, 5);
		t.forge.failNext("dismissReview", REFUSED);
		const second = t.forge.addPullRequest({ repo: REPO, number: 6, headSha: shared, headRef: "two" });
		await t.sendPullRequest("opened", second);

		const check = await t.approvalsCheck(first, HELD);

		expect(check.status).toBe("in_progress");
		expect(check.output?.summary).toContain(`review ${approval!.id}`);
		expect(t.forge.approvals(REPO, 5)).toMatchObject([{ id: approval!.id, state: "approved" }]);
	});

	it("changes nothing in Observe mode, where Open Ship never approves", async () => {
		const t = await start("observe");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 4 });
		await t.sendPullRequest("opened", pr);
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		t.forge.failNext("dismissReview", REFUSED);
		await t.sendReview(pr, { author: "reviewer", state: "approved" });

		const check = await t.approvalsCheck(pr, "(observe mode) Passed and approved by Open Ship");
		expect(check.conclusion).toBe("neutral");
		expect(t.forge.approvals(REPO, 4)).toEqual([]);
	});
});

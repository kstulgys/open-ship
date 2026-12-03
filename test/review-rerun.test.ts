import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeCheck, FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

// The re-run button on an Open Ship Check sends `check_run.rerequested`. On the Review Check it works as
// `@open-ship review`; on the Approvals Check it works as `@open-ship approvals rerun`.

const REPO = "acme/app";
const MAINTAINER = "maintainer";

function reviewChecks(t: TestInstance, pr: FakePullRequest): readonly FakeCheck[] {
	return t.forge.checks(pr.repo).filter((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha);
}

describe.each(RUNTIMES)("Re-run from the Review Check (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(): Promise<TestInstance> {
		instance = await startOn();
		instance.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		instance.forge.setPermission(REPO, MAINTAINER, "write");
		return instance;
	}

	/** Open a pull request and wait until its automatic Review, and the Run of that Review, have ended. */
	async function reviewed(t: TestInstance, number: number): Promise<{ pr: FakePullRequest; check: FakeCheck }> {
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		t.lens.replyWithFindings([]);
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		// The Run ends just after its Check completes; the sentinel Review of settle() gives it that time.
		await t.settle();
		return { pr, check: reviewChecks(t, pr)[0]! };
	}

	it("starts a Review of the head commit and completes the same Check again", async () => {
		const t = await start();
		const { pr, check } = await reviewed(t, 1);
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		t.verifier.judge(() => "confirmed");

		const response = await t.sendCheckRerun(pr, check);
		expect(response.status).toBe(202);
		await t.forge.waitFor((f) => f.reviews(REPO, 1).length === 2 && reviewChecks(t, pr).every((c) => c.status === "completed"));

		expect(reviewChecks(t, pr)).toMatchObject([{ id: check.id, status: "completed", conclusion: "neutral" }]);
		expect(reviewChecks(t, pr)[0]?.output?.summary).toContain("The total starts at 1.");
	});

	it("works on the Review Check of a fork pull request, which GitHub sends with no pull requests", async () => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: REPO, number: 5, fork: true });
		t.lens.replyWithFindings([]);
		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await t.reviewCompleted(pr);
		await t.settle();
		const check = reviewChecks(t, pr)[0]!;
		t.lens.replyWithFindings([]);

		await t.sendCheckRerun(pr, check);
		await t.forge.waitFor((f) => f.reviews(REPO, 5).length === 2 && reviewChecks(t, pr).every((c) => c.status === "completed"));

		expect(reviewChecks(t, pr)).toMatchObject([{ id: check.id, status: "completed" }]);
	});

	it("starts nothing on the Check of a commit that is no longer the head commit", async () => {
		const t = await start();
		const { pr, check } = await reviewed(t, 6);
		t.forge.push(pr, { headSha: "push6".padEnd(40, "0"), diff: "diff --git a/b b/b\n" });
		const calls = t.lens.calls;

		await t.sendCheckRerun(pr, check);
		await t.settle();

		expect(reviewChecks(t, pr)).toEqual([check]);
		expect(t.lens.calls).toBe(calls + 1);
	});

	it("starts nothing for a person without write access", async () => {
		const t = await start();
		t.forge.setPermission(REPO, "reader", "read");
		const { pr, check } = await reviewed(t, 2);
		const calls = t.lens.calls;

		await t.sendCheckRerun(pr, check, { author: "reader" });
		await t.settle();

		expect(reviewChecks(t, pr)).toEqual([check]);
		expect(t.forge.reviews(REPO, 2)).toHaveLength(1);
		expect(t.lens.calls).toBe(calls + 1);
	});

	it("starts nothing while a Review of the head commit runs", async () => {
		const t = await start();
		const { pr, check } = await reviewed(t, 3);
		const lens = t.lens.hold();
		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await lens.reached;

		await t.sendCheckRerun(pr, check, { author: MAINTAINER });
		lens.release([]);
		await t.forge.waitFor(() => reviewChecks(t, pr).length === 2 && reviewChecks(t, pr).every((c) => c.status === "completed"));
		await t.settle();

		expect(reviewChecks(t, pr)[0]).toEqual(check);
		expect(t.forge.reviews(REPO, 3)).toHaveLength(2);
	});
});

describe.each(RUNTIMES)("Review Check titles (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("shows \"Review queued\" at creation and \"Review in progress\" once a Lens starts", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, { review: { trigger: "manual", level: "deep" } });
		t.forge.setPermission(REPO, MAINTAINER, "write");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 4 });
		const created = t.forge.holdNext("createCheck");
		const lens = t.lens.hold();

		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await created.reached;
		expect(reviewChecks(t, pr)).toMatchObject([{ status: "queued", output: { title: "Review queued" } }]);
		expect(reviewChecks(t, pr)[0]?.output?.summary).toContain("Deep Review level");

		created.release();
		await lens.reached;
		expect(reviewChecks(t, pr)).toMatchObject([{ status: "in_progress", output: { title: "Review in progress" } }]);
		expect(reviewChecks(t, pr)[0]?.output?.summary).toContain("Deep Review level");

		lens.release([]);
		await t.reviewCompleted(pr);
		expect(reviewChecks(t, pr)[0]?.output?.title).toBe("No findings");
	});
});


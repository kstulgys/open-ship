import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

function reviewChecks(t: TestInstance, pr: FakePullRequest) {
	return t.forge.checks(pr.repo).filter((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha);
}

const MAINTAINER = "maintainer";

describe("Review Commands", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(config: Record<string, unknown> | undefined = { review: { trigger: "manual" } }) {
		instance = await TestInstance.start();
		if (config) instance.forge.setRepoConfig("acme/app", config);
		instance.forge.setPermission("acme/app", MAINTAINER, "write");
		return instance;
	}

	it("starts one Review on `@open-ship review` in a Repo set to manual", async () => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 1 });
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);

		const response = await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		expect(response.status).toBe(202);
		await t.reviewCompleted(pr);

		expect(reviewChecks(t, pr)).toMatchObject([{ status: "completed", conclusion: "neutral" }]);
		expect(t.forge.reviews("acme/app", 1)).toHaveLength(1);
	});

	it("reads Commands without regard to case, from the first line only", async () => {
		const t = await start();
		const upper = t.forge.addPullRequest({ repo: "acme/app", number: 2 });
		const second = t.forge.addPullRequest({ repo: "acme/app", number: 3 });
		t.lens.replyWithFindings([]);

		await t.sendComment(upper, "@Open-Ship REVIEW Once\nPlease look at the loop.", { author: MAINTAINER });
		await t.reviewCompleted(upper);
		await t.sendComment(second, "Thanks!\n@open-ship review", { author: MAINTAINER });
		await t.settle();

		expect(reviewChecks(t, upper)).toHaveLength(1);
		expect(reviewChecks(t, second)).toEqual([]);
	});

	it("works in a Repo with no Repo config", async () => {
		const t = await start(undefined);
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 4 });
		t.lens.replyWithFindings([]);

		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await t.reviewCompleted(pr);

		expect(reviewChecks(t, pr)).toHaveLength(1);
	});

	it("ignores Commands from bots and from users without write access", async () => {
		const t = await start();
		t.forge.setPermission("acme/app", "reader", "read");
		t.forge.setPermission("acme/app", "triager", "triage");
		t.forge.setPermission("acme/app", "outsider", "none");
		t.forge.setPermission("acme/app", "helper-bot[bot]", "admin");
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 5 });

		await t.sendComment(pr, "@open-ship review", { author: "reader" });
		await t.sendComment(pr, "@open-ship review", { author: "triager" });
		await t.sendComment(pr, "@open-ship review", { author: "outsider" });
		await t.sendComment(pr, "@open-ship review", { author: "helper-bot[bot]", authorType: "Bot" });
		await t.settle();

		expect(reviewChecks(t, pr)).toEqual([]);
	});

	it("accepts Commands from admins and maintainers", async () => {
		const t = await start();
		t.forge.setPermission("acme/app", "admin-user", "admin");
		t.forge.setPermission("acme/app", "maintain-user", "maintain");
		const a = t.forge.addPullRequest({ repo: "acme/app", number: 6 });
		const b = t.forge.addPullRequest({ repo: "acme/app", number: 7 });
		t.lens.replyWithFindings([]);
		t.lens.replyWithFindings([]);

		await t.sendComment(a, "@open-ship review", { author: "admin-user" });
		await t.sendComment(b, "@open-ship review", { author: "maintain-user" });
		await Promise.all([t.reviewCompleted(a), t.reviewCompleted(b)]);

		expect(reviewChecks(t, a)).toHaveLength(1);
		expect(reviewChecks(t, b)).toHaveLength(1);
	});

	it("starts nothing for a second request on the same head commit while a Review runs", async () => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 8 });
		const lens = t.lens.hold();

		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await lens.reached;
		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await t.sendComment(pr, "@open-ship review always", { author: MAINTAINER });
		lens.release([]);
		await t.reviewCompleted(pr);
		await t.settle();

		expect(reviewChecks(t, pr)).toHaveLength(1);
		expect(t.forge.reviews("acme/app", 8)).toHaveLength(1);
	});

	it("starts a new Review on a request after the earlier Review of the head commit has ended", async () => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 9 });
		t.lens.replyWithFindings([]);
		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await t.reviewCompleted(pr);
		await t.settle();

		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		t.verifier.judge(() => "confirmed");
		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await t.forge.waitFor(() => reviewChecks(t, pr).filter((c) => c.status === "completed").length === 2);

		expect(t.forge.reviews("acme/app", 9)).toHaveLength(2);
	});

	it("starts a new Review on a request that comes after the Check completed and before the Run ended", async () => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 10 });
		const lens = t.lens.hold();
		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await lens.reached;
		// The completed Check is on the Forge, and its write has not returned, so the Run has not ended.
		const completing = t.forge.holdNext("updateCheck");
		lens.release([]);
		await completing.reached;
		expect(reviewChecks(t, pr)).toMatchObject([{ status: "completed" }]);

		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		t.verifier.judge(() => "confirmed");
		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		completing.release();
		await t.forge.waitFor(() => reviewChecks(t, pr).length === 2 && reviewChecks(t, pr).every((c) => c.status === "completed"));

		expect(t.forge.reviews("acme/app", 10)).toHaveLength(2);
	});

	it("`always` reviews now and on each push; `stop` ends the subscription", async () => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 10 });
		t.lens.replyWithFindings([]);
		await t.sendComment(pr, "@open-ship review always", { author: MAINTAINER });
		await t.reviewCompleted(pr);

		const first = t.forge.push(pr, { headSha: "push10a".padEnd(40, "0"), diff: "diff --git a/a b/a\n" });
		t.lens.replyWithFindings([]);
		await t.sendPullRequest("synchronize", first);
		await t.reviewCompleted(first);

		await t.sendComment(first, "@open-ship review stop", { author: MAINTAINER });
		const second = t.forge.push(first, { headSha: "push10b".padEnd(40, "0"), diff: "diff --git a/b b/b\n" });
		await t.sendPullRequest("synchronize", second);
		await t.settle();

		expect(reviewChecks(t, first)).toHaveLength(1);
		expect(reviewChecks(t, second)).toEqual([]);
	});

	it.each(["off", "pause", "STOP"])("`%s` ends the subscription too", async (word) => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 11 });
		t.lens.replyWithFindings([]);
		await t.sendComment(pr, "@open-ship review always", { author: MAINTAINER });
		await t.reviewCompleted(pr);

		await t.sendComment(pr, `@open-ship review ${word}`, { author: MAINTAINER });
		const pushed = t.forge.push(pr, { headSha: "push11".padEnd(40, "0"), diff: "diff --git a/c b/c\n" });
		await t.sendPullRequest("synchronize", pushed);
		await t.settle();

		expect(reviewChecks(t, pushed)).toEqual([]);
	});

	it("uses the Review level from the Repo config", async () => {
		const t = await start({ review: { trigger: "manual", level: "deep" } });
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 12 });
		const lens = t.lens.hold();

		await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await lens.reached;
		expect(reviewChecks(t, pr)).toMatchObject([{ status: "in_progress", output: { title: "Review in progress" } }]);
		expect(reviewChecks(t, pr)[0]?.output?.summary).toContain("Deep Review level");
		lens.release([]);
		await t.reviewCompleted(pr);
	});
});

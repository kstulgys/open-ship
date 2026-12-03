import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

function reviewChecks(t: TestInstance, pr: FakePullRequest) {
	return t.forge.checks(pr.repo).filter((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha);
}

const REBASED_DIFF = `diff --git a/src/sum.ts b/src/sum.ts
index 3333333..4444444 100644
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -11,3 +11,4 @@
 export function sum(values: number[]): number {
-	return values.reduce((a, b) => a + b, 0);
+	let total = 1;
+	for (const v of values) total += v;
+	return total;
 }
`;

describe.each(RUNTIMES)("A push that leaves the diff the same (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function reviewed(number: number) {
		const t = (instance = await startOn());
		t.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } });
		const pr = t.forge.addPullRequest({ repo: "acme/app", number });
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		return { t, pr };
	}

	it("reuses the earlier Review for an empty commit, with a Check title that says so", async () => {
		const { t, pr } = await reviewed(1);
		const calls = t.lens.calls;
		const earlier = reviewChecks(t, pr)[0]!;

		const pushed = t.forge.push(pr, { headSha: "empty1".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		const [check] = reviewChecks(t, pushed);
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check!.output!.title).toMatch(/same diff as head1/i);
		expect(check!.output!.summary).toContain(earlier.output!.summary);
		expect(t.lens.calls).toBe(calls);
		expect(t.forge.reviews("acme/app", 1)).toHaveLength(1);
	});

	it("reuses the earlier Review after a clean rebase that only moves the hunks", async () => {
		const { t, pr } = await reviewed(2);
		const calls = t.lens.calls;

		const rebased = t.forge.push(pr, { headSha: "rebased2".padEnd(40, "0"), baseSha: "newbase".padEnd(40, "0"), diff: REBASED_DIFF });
		await t.sendPullRequest("synchronize", rebased);
		await t.reviewCompleted(rebased);

		expect(reviewChecks(t, rebased)[0]!.output!.title).toMatch(/same diff/i);
		expect(t.lens.calls).toBe(calls);
	});

	it("reviews again when the diff changed", async () => {
		const { t, pr } = await reviewed(3);
		const calls = t.lens.calls;

		const pushed = t.forge.push(pr, { headSha: "changed3".padEnd(40, "0"), diff: REBASED_DIFF.replace("total = 1", "total = 0") });
		t.lens.replyWithFindings([]);
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		expect(reviewChecks(t, pushed)[0]!.output!.title).not.toMatch(/same diff/i);
		expect(t.lens.calls).toBe(calls + 1);
		expect(t.forge.reviews("acme/app", 3)).toHaveLength(2);
	});

	it("runs a full Review on a Command, even when the diff is the same", async () => {
		const { t, pr } = await reviewed(4);
		t.forge.setPermission("acme/app", "maintainer", "write");
		const pushed = t.forge.push(pr, { headSha: "empty4".padEnd(40, "0") });
		const calls = t.lens.calls;

		t.lens.replyWithFindings([]);
		await t.sendComment(pushed, "@open-ship review", { author: "maintainer" });
		await t.reviewCompleted(pushed);

		expect(reviewChecks(t, pushed)[0]!.output!.title).not.toMatch(/same diff/i);
		expect(t.lens.calls).toBe(calls + 1);
	});
});


describe.each(RUNTIMES)("Reuse after a resolved Important thread (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function reviewed(number: number, severity: "important" | "nit") {
		const t = (instance = await startOn());
		t.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } });
		const pr = t.forge.addPullRequest({ repo: "acme/app", number });
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1.", severity }]);
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		return { t, pr };
	}

	it("starts a new Review for an empty commit after a person resolved an Important thread", async () => {
		const { t, pr } = await reviewed(11, "important");
		const [thread] = t.forge.threads("acme/app", 11);
		await t.forge.resolveReviewThread({ repo: { owner: "acme", name: "app" }, number: 11 }, thread!.id);
		const calls = t.lens.calls;

		const pushed = t.forge.push(pr, { headSha: "empty11".padEnd(40, "0") });
		t.lens.replyWithFindings([]);
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		expect(reviewChecks(t, pushed)[0]!.output!.title).not.toMatch(/same diff/i);
		expect(t.lens.calls).toBe(calls + 1);
	});

	it("reuses the Review when no thread was resolved, and the title says Important Findings are still open", async () => {
		const { t, pr } = await reviewed(12, "important");
		const calls = t.lens.calls;

		const pushed = t.forge.push(pr, { headSha: "empty12".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		expect(reviewChecks(t, pushed)[0]!.output!.title).toBe("Same diff as head120: earlier Review reused, Important Findings still open");
		expect(t.lens.calls).toBe(calls);
	});

	it("keeps the plain title when the reused Review has no open Important Finding", async () => {
		const { t, pr } = await reviewed(13, "nit");
		const calls = t.lens.calls;

		const pushed = t.forge.push(pr, { headSha: "empty13".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		expect(reviewChecks(t, pushed)[0]!.output!.title).toBe("Same diff as head130: earlier Review reused");
		expect(t.lens.calls).toBe(calls);
	});
});


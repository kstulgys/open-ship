import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { findingsMessage } from "./harness/scripted-models.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

// A later automatic Review covers only the change since the last Review, when the head commit of that Review is an
// ancestor of the new head commit. Commands, re-runs, a Review level change and a rewritten branch give a full Review.

const REPO = "acme/app";

/** The pull request diff after the second push: src/sum.ts as before, and a new file src/avg.ts. */
const SECOND_DIFF = `diff --git a/src/sum.ts b/src/sum.ts
index 1111111..2222222 100644
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -1,3 +1,4 @@
 export function sum(values: number[]): number {
-	return values.reduce((a, b) => a + b, 0);
+	let total = 1;
+	for (const v of values) total += v;
+	return total;
 }
diff --git a/src/avg.ts b/src/avg.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/avg.ts
@@ -0,0 +1,3 @@
+export function avg(values: number[]): number {
+	return sum(values) / values.length;
+}
`;

/** The change of the second push alone: the new file src/avg.ts. */
const SECOND_CHANGE = `diff --git a/src/avg.ts b/src/avg.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/avg.ts
@@ -0,0 +1,3 @@
+export function avg(values: number[]): number {
+	return sum(values) / values.length;
+}
`;

const IN_CHANGE = { path: "src/avg.ts", line: 2, body: "avg([]) divides by zero." };
const OUTSIDE_CHANGE = { path: "src/sum.ts", line: 2, body: "The total starts at 1, so sum([]) returns 1.", severity: "nit" as const };

/** Two people approve a change, or one person after a clean Review. */
const RELAX_ON_CLEAN_REVIEW = {
	version: 1,
	mode: "enforce",
	rules: [
		{
			purpose: "Code changes",
			paths: ["**"],
			verdict: { open_ship: "comments", seats: 2 },
			override: [{ if: "open-ship/code_review = pass", verdict: { seats: 1 } }],
		},
	],
};

function reviewCheck(t: TestInstance, pr: FakePullRequest) {
	return t.forge.checks(REPO).find((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha)!;
}

describe.each(RUNTIMES)("A later automatic Review (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** A pull request in a Repo with trigger every-push whose first Review found nothing. */
	async function reviewedOnce(number: number, config: Record<string, unknown> = { review: { trigger: "every-push" } }) {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, config);
		t.forge.setPermission(REPO, "maintainer", "write");
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		t.lens.replyWithFindings([]);
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		return { t, pr };
	}

	it("reports Findings only on the lines of the new change, and names both commits", async () => {
		const { t, pr } = await reviewedOnce(1);
		const pushed = t.forge.push(pr, { headSha: "second1".padEnd(40, "0"), diff: SECOND_DIFF, change: SECOND_CHANGE });
		t.lens.fallback(() => findingsMessage([IN_CHANGE, OUTSIDE_CHANGE]));

		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		const second = t.forge.reviews(REPO, 1)[1]!;
		expect(second.comments.map((c) => `${c.path}:${c.line}`)).toEqual(["src/avg.ts:2"]);
		const summary = reviewCheck(t, pushed).output!.summary;
		expect(summary).toContain("src/avg.ts:2");
		expect(summary).not.toContain("src/sum.ts:2");
		expect(summary).toContain(pr.headSha.slice(0, 7));
		expect(summary).toContain(pushed.headSha.slice(0, 7));
		expect(second.body).toContain(pr.headSha.slice(0, 7));
	});
	it("keeps an Important Candidate finding outside the lines of the new change, and drops a Nit there", async () => {
		const { t, pr } = await reviewedOnce(7);
		const important = { path: "src/sum.ts", line: 3, body: "The loop adds to a total that starts at 1." };
		const pushed = t.forge.push(pr, { headSha: "second7".padEnd(40, "0"), diff: SECOND_DIFF, change: SECOND_CHANGE });
		t.lens.fallback(() => findingsMessage([IN_CHANGE, OUTSIDE_CHANGE, important]));

		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		const second = t.forge.reviews(REPO, 7)[1]!;
		expect(second.comments.map((c) => `${c.path}:${c.line}`).sort()).toEqual(["src/avg.ts:2", "src/sum.ts:3"]);
		const summary = reviewCheck(t, pushed).output!.summary;
		expect(summary).toContain("covered only the change");
		expect(summary).not.toContain("src/sum.ts:2");
	});

	/** Push the second change with `change`, or as a force push without it, and wait for its automatic Review. */
	async function push(t: TestInstance, pr: FakePullRequest, sha: string, change?: string) {
		const pushed = t.forge.push(pr, { headSha: sha.padEnd(40, "0"), diff: SECOND_DIFF, ...(change !== undefined && { change }) });
		t.lens.fallback(() => findingsMessage([IN_CHANGE, OUTSIDE_CHANGE]));
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);
		return pushed;
	}

	function newestReview(t: TestInstance, number: number) {
		return t.forge.reviews(REPO, number).at(-1)!;
	}

	it("gives a full Review after a force push that drops the earlier head commit", async () => {
		const { t, pr } = await reviewedOnce(2);

		const pushed = await push(t, pr, "forced2");

		expect(newestReview(t, 2).comments.map((c) => `${c.path}:${c.line}`).sort()).toEqual(["src/avg.ts:2", "src/sum.ts:2"]);
		expect(reviewCheck(t, pushed).output!.summary).not.toContain("covered only the change");
	});

	it("gives a full Review when the commits since the last Review hold a merge commit", async () => {
		const { t, pr } = await reviewedOnce(8);
		// A merge of the base branch: the change since the last Review also holds code of the base branch.
		const pushed = t.forge.push(pr, { headSha: "merged8".padEnd(40, "0"), diff: SECOND_DIFF, change: SECOND_CHANGE, merge: true });
		t.lens.fallback(() => findingsMessage([IN_CHANGE, OUTSIDE_CHANGE]));

		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		expect(reviewCheck(t, pushed).output!.summary).not.toContain("covered only the change");
		expect(newestReview(t, 8).comments.map((c) => `${c.path}:${c.line}`).sort()).toEqual(["src/avg.ts:2", "src/sum.ts:2"]);
	});

	it("gives a full Review on @open-ship review after a push", async () => {
		const { t, pr } = await reviewedOnce(3);
		const pushed = await push(t, pr, "second3", SECOND_CHANGE);
		expect(newestReview(t, 3).comments).toHaveLength(1);

		await t.sendComment(pushed, "@open-ship review", { author: "maintainer" });
		await t.forge.waitFor((f) => f.reviews(REPO, 3).length === 3);
		await t.reviewCompleted(pushed);

		expect(newestReview(t, 3).body).not.toContain("covered only the change");
		expect(newestReview(t, 3).body).toContain("2 findings in second3");
	});

	it("gives a full Review on the re-run button after a push", async () => {
		const { t, pr } = await reviewedOnce(4);
		const pushed = await push(t, pr, "second4", SECOND_CHANGE);
		await t.settle();

		await t.sendCheckRerun(pushed, reviewCheck(t, pushed), { author: "maintainer" });
		await t.forge.waitFor((f) => f.reviews(REPO, 4).length === 3 && reviewCheck(t, pushed).status === "completed");

		const summary = reviewCheck(t, pushed).output!.summary;
		expect(summary).not.toContain("covered only the change");
		expect(summary).toContain("src/sum.ts:2");
	});

	it("gives a full Review when the Review level changed between pushes", async () => {
		const { t, pr } = await reviewedOnce(5);
		// The Instance config of the test harness sets the Quick Review level.
		t.forge.setRepoConfig(REPO, { review: { trigger: "every-push", level: "standard" } });

		const pushed = await push(t, pr, "second5", SECOND_CHANGE);

		expect(reviewCheck(t, pushed).output!.summary).not.toContain("covered only the change");
		expect(newestReview(t, 5).comments.map((c) => `${c.path}:${c.line}`).sort()).toEqual(["src/avg.ts:2", "src/sum.ts:2"]);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("still counts an open Important Finding of the first Review, so open-ship/code_review fails", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, { review: { trigger: "every-push" } });
		t.forge.setPolicy(REPO, RELAX_ON_CLEAN_REVIEW);
		const pr = t.forge.addPullRequest({ repo: REPO, number: 6 });
		// The first Review reports an Important Finding on a line outside the diff, so it has no thread.
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 40, body: "sum() is called with a string in src/main.ts." }]);
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");

		const pushed = t.forge.push(pr, { headSha: "second6".padEnd(40, "0"), diff: SECOND_DIFF, change: SECOND_CHANGE });
		t.lens.fallback(() => findingsMessage([]));
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		const summary = reviewCheck(t, pushed).output!.summary;
		expect(summary).toContain("covered only the change");
		expect(summary).toContain('"important":1');
		const approvals = await t.approvalsCheck(pushed, "Waiting on human review from any person (1/2)");
		expect(approvals.output?.summary).toContain("`open-ship/code_review`: fail");
	});
});


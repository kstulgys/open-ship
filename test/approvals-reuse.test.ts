import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffOf } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";
import { pullRequestReviewPayload } from "./harness/webhooks.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";

function sha(word: string): string {
	return word.padEnd(40, "0");
}

/** The default diff after a clean rebase: the same lines added and removed, at other line numbers. */
const REBASED_DIFF = `diff --git a/src/sum.ts b/src/sum.ts
index 3333333..4444444 100644
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -12,3 +12,4 @@ import { log } from "./log.ts";
 export function sum(values: number[]): number {
-	return values.reduce((a, b) =&gt; a + b, 0);
+	let total = 1;
+	for (const v of values) total += v;
+	return total;
 }
`.replaceAll("&gt;", ">");

/** The default diff with the variable renamed: other lines, the same change. */
const RENAMED_DIFF = REBASED_DIFF.replaceAll("total", "count");

/** A diff that adds a file: a new change. */
const NEW_FILE_DIFF = diffOf("src/sum.ts", { path: "src/new.ts", status: "added" });

/** A Classifier that rates how risky a change is. */
const CHANGE_RISK = {
	version: 1,
	description: "How risky is this change to ship?",
	model: "classifier",
	prompt: "Rate how risky this change is to ship.",
	outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
};

/** Two Seats: the opener fills one, a maintainer the other. `reuse` decides what a push keeps. */
function policy(reuse: unknown, openShip = "comments"): Record<string, unknown> {
	return {
		version: 1,
		mode: "enforce",
		rules: [{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: openShip, seats: 2 }, ...(reuse !== undefined && { reuse }) }],
	};
}

describe.each(RUNTIMES)("Diff Classifier and reuse (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(p: Record<string, unknown>): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, p);
		return t;
	}

	/** Open a pull request and let a maintainer approve its head commit. */
	async function approved(t: TestInstance, number: number, title = "Passed with no approval from Open Ship"): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, title);
		return pr;
	}

	async function push(t: TestInstance, pr: FakePullRequest, head: string, diff: string): Promise<FakePullRequest> {
		const pushed = t.forge.push(pr, { headSha: sha(head), diff });
		await t.sendPullRequest("synchronize", pushed);
		return pushed;
	}

	it("finds a clean rebase trivial with no model call, and keeps the approval for a Rule that reuses Seats", async () => {
		const t = await start(policy({ seats: "open-ship/diff <= same_intent" }));
		const pr = await approved(t, 1);

		const rebased = await push(t, pr, "rebased1", REBASED_DIFF);

		const check = await t.approvalsCheck(rebased, "Passed with no approval from Open Ship");
		expect(check.conclusion).toBe("success");
		expect(check.output?.summary).toContain("`open-ship/diff`: diff = trivial");
		expect(check.output?.summary).toContain("@maintainer");
		expect(t.classifier.calls).toBe(0);
	});

	it("asks the classifier Model role about a push that changes the diff: same_intent keeps the approval, different does not", async () => {
		const t = await start(policy({ seats: "open-ship/diff <= same_intent" }));
		const pr = await approved(t, 2);

		t.classifier.replyWithClassification({ diff: "same_intent" });
		const renamed = await push(t, pr, "renamed2", RENAMED_DIFF);
		const check = await t.approvalsCheck(renamed, "Passed with no approval from Open Ship");
		expect(check.output?.summary).toContain("`open-ship/diff`: diff = same_intent");
		expect(check.output?.summary).toContain("@maintainer");
		expect(t.classifier.calls).toBe(1);

		t.classifier.replyWithClassification({ diff: "different" });
		const changed = await push(t, renamed, "changed2", NEW_FILE_DIFF);
		const after = await t.approvalsCheck(changed, "Waiting on human review from any person (1/2)");
		expect(after.output?.summary).toContain("`open-ship/diff`: diff = different");
		expect(after.output?.summary).not.toContain("@maintainer");
		expect(t.classifier.calls).toBe(2);
	});

	it("keeps nothing when the reuse condition has no answer", async () => {
		const t = await start(policy({ seats: "open-ship/diff <= same_intent" }));
		t.forge.setRepoConfig(REPO, { review: { trigger: "manual" }, spend_limits: { approvals: 0 } });
		const pr = await approved(t, 3);

		const renamed = await push(t, pr, "renamed3", RENAMED_DIFF);

		const check = await t.approvalsCheck(renamed, "Waiting on human review from any person (1/2)");
		expect(check.output?.summary).toContain("`open-ship/diff`: no result (error)");
		expect(t.classifier.calls).toBe(0);
	});

	it("never keeps a dismissed approval", async () => {
		const t = await start(policy({ seats: "open-ship/diff <= same_intent" }));
		const pr = await approved(t, 4);
		const ref = { repo: { owner: "acme", name: "app" }, number: 4 };
		const review = (await t.forge.listSubmittedReviews(ref)).find((r) => r.author === "maintainer")!;
		await t.forge.dismissReview(ref, review.id, "Stale");
		await t.sendWebhook(
			"pull_request_review",
			pullRequestReviewPayload("dismissed", pr, { id: review.id, author: "maintainer", authorType: "User", state: "dismissed", commitId: pr.headSha }),
		);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");

		const rebased = await push(t, pr, "rebased4", REBASED_DIFF);

		const check = await t.approvalsCheck(rebased, "Waiting on human review from any person (1/2)");
		expect(check.output?.summary).toContain("`open-ship/diff`: diff = trivial");
	});

	it("keeps Open Ship's own approval after a kept push, and dismisses it after a push that is not kept", async () => {
		const t = await start(policy({ seats: "open-ship/diff <= same_intent" }, "approves"));
		const pr = await approved(t, 5, "Passed and approved by Open Ship");

		const rebased = await push(t, pr, "rebased5", REBASED_DIFF);
		await t.approvalsCheck(rebased, "Passed and approved by Open Ship");
		t.classifier.replyWithClassification({ diff: "same_intent" });
		const renamed = await push(t, rebased, "renamed5", RENAMED_DIFF);
		await t.approvalsCheck(renamed, "Passed and approved by Open Ship");
		expect(t.forge.approvals(REPO, 5)).toMatchObject([{ state: "approved", commitId: pr.headSha }]);

		t.classifier.replyWithClassification({ diff: "different" });
		const changed = await push(t, renamed, "changed5", NEW_FILE_DIFF);
		await t.approvalsCheck(changed, "Waiting on human review from any person (1/2)");
		const [first, ...rest] = t.forge.approvals(REPO, 5);
		expect(rest).toEqual([]);
		expect(first).toMatchObject({ state: "dismissed", commitId: pr.headSha });
		expect(first!.dismissMessage).toMatch(/new commit/);
	});

	it("counts the Diff Classifier's Spend toward the Approvals Spend limit", async () => {
		const t = await start(policy({ seats: "open-ship/diff <= same_intent" }));
		t.forge.setRepoConfig(REPO, { review: { trigger: "manual" } });
		t.classifier.prices = { input: 1, output: 1 };
		const pr = await approved(t, 6);
		t.classifier.replyWithClassification({ diff: "same_intent" });
		const renamed = await push(t, pr, "renamed6", RENAMED_DIFF);
		await t.approvalsCheck(renamed, "Passed with no approval from Open Ship");
		const spent = t.spend.total({ repo: REPO, agent: "approvals" }).cost ?? 0;
		expect(spent).toBeGreaterThan(0);

		// The Diff Classifier's Spend alone reaches the limit, so the next run does not start.
		t.forge.setRepoConfig(REPO, { review: { trigger: "manual" }, spend_limits: { approvals: spent } });
		const changed = await push(t, renamed, "changed6", NEW_FILE_DIFF);
		const check = await t.approvalsCheck(changed, "Waiting on human review from any person (1/2)");
		expect(check.output?.summary).toContain("`open-ship/diff`: no result (error)");
		expect(t.classifier.calls).toBe(1);
	});

	it("keeps a Classifier answer of the earlier head commit when reuse names that Classifier", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 2 },
					override: [{ if: "repo/change_risk <= medium", verdict: { seats: 1 } }],
					reuse: { "repo/change_risk": "open-ship/diff = trivial" },
				},
			],
		});
		t.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		t.classifier.replyWithClassification({ risk: "low" });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 7 });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		const rebased = await push(t, pr, "rebased7", REBASED_DIFF);

		const check = await t.approvalsCheck(rebased, "Passed with no approval from Open Ship");
		expect(check.output?.summary).toMatch(/`repo\/change_risk`: risk = low .*\(kept from head700\)/);
		expect(t.classifier.calls).toBe(1);
	});

	it("keeps a Classifier answer that the reuse of an override names, for the condition of that override", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 2 },
					override: [{ if: "repo/change_risk <= medium", verdict: { seats: 1 }, reuse: { "repo/change_risk": "open-ship/diff = trivial" } }],
				},
			],
		});
		t.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		t.classifier.replyWithClassification({ risk: "low" });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 10 });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		const rebased = await push(t, pr, "rebased10", REBASED_DIFF);

		const check = await t.approvalsCheck(rebased, "Passed with no approval from Open Ship");
		expect(check.output?.summary).toMatch(/`repo\/change_risk`: risk = low .*\(kept from head100\)/);
		expect(t.classifier.calls).toBe(1);
	});

	it("keeps both approvals and Classifier answers with a bare condition in an override", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 3 },
					override: [{ if: "repo/change_risk <= medium", verdict: { seats: 2 }, reuse: "open-ship/diff = trivial" }],
				},
			],
		});
		t.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		t.classifier.replyWithClassification({ risk: "low" });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 11 });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		const rebased = await push(t, pr, "rebased11", REBASED_DIFF);

		const check = await t.approvalsCheck(rebased, "Passed with no approval from Open Ship");
		expect(check.output?.summary).toMatch(/`repo\/change_risk`: risk = low .*\(kept from head110\)/);
		expect(check.output?.summary).toContain("@maintainer");
		expect(t.classifier.calls).toBe(1);
	});

	it("keeps nothing for a Rule whose chosen override unsets reuse", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 2 },
					reuse: "open-ship/diff <= same_intent",
					override: [{ if: "pr/files_changed >= 1", reuse: "unset" }],
				},
			],
		});
		const pr = await approved(t, 8);

		const rebased = await push(t, pr, "rebased8", REBASED_DIFF);

		await t.approvalsCheck(rebased, "Waiting on human review from any person (1/2)");
	});

	it("cannot use a Policy whose reuse cannot be read", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [
				{ purpose: "A", paths: ["a/**"], verdict: { open_ship: "comments" }, reuse: { seats: "open-ship/diff <= tiny", "open-ship/diff": true, colour: true } },
				{ purpose: "B", paths: ["b/**"], verdict: { open_ship: "comments" }, reuse: "unset" },
				{ purpose: "C", paths: ["c/**"], verdict: { open_ship: "comments" }, override: [{ if: true, reuse: { "open-ship/diff": true } }] },
			],
		});
		const pr = t.forge.addPullRequest({ repo: REPO, number: 9 });
		await t.sendPullRequest("opened", pr);

		const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
		for (const key of ["rules[0].reuse.seats", "rules[0].reuse.open-ship/diff", "rules[0].reuse.colour", "rules[1].reuse", "rules[2].override[0].reuse.open-ship/diff"]) {
			expect(check.output?.summary).toContain(`\`${key}\``);
		}
		expect(check.output?.summary).toContain("open-ship/diff is trivial, same_intent, different");
	});
});

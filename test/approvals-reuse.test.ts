import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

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

/** Two Seats: the opener fills one, a maintainer the other. `reuse` decides what a push keeps. */
function policy(reuse: unknown, openShip = "comments"): Record<string, unknown> {
	return {
		version: 1,
		mode: "enforce",
		rules: [{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: openShip, seats: 2 }, ...(reuse !== undefined && { reuse }) }],
	};
}

describe("Diff Classifier and reuse", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(p: Record<string, unknown>): Promise<TestInstance> {
		const t = (instance = await TestInstance.start());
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
});

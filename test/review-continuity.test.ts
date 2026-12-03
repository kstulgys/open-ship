import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { inlineComment } from "../src/review/findings.ts";
import { findingsMessage as findingsMessageFor, userText } from "./harness/scripted-models.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const FIXED_DIFF = `diff --git a/src/sum.ts b/src/sum.ts
index 1111111..5555555 100644
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -1,3 +1,4 @@
 export function sum(values: number[]): number {
-	return values.reduce((a, b) => a + b, 0);
+	let total = 0;
+	for (const v of values) total += v;
+	return total;
 }
`;

const COMMENTED_DIFF = `diff --git a/src/sum.ts b/src/sum.ts
index 1111111..6666666 100644
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -1,3 +1,5 @@
 export function sum(values: number[]): number {
-	return values.reduce((a, b) => a + b, 0);
+	let total = 1;
+	for (const v of values) total += v;
+	// The total starts at 1 on purpose.
+	return total;
 }
`;

const FINDING = { path: "src/sum.ts", line: 2, body: "The total starts at 1, so sum([]) returns 1." };
const REPLY = "Starting at 1 is intended: callers add one sentinel value. See docs/sum.md.";

describe.each(RUNTIMES)("Review continuity (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** A pull request whose first Review posted one Finding on src/sum.ts line 2. */
	async function reviewedOnce(number: number) {
		const t = (instance = await startOn());
		t.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } });
		const pr = t.forge.addPullRequest({ repo: "acme/app", number });
		t.lens.replyWithFindings([FINDING]);
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		const [thread] = t.forge.threads("acme/app", number);
		expect(thread).toMatchObject({ path: "src/sum.ts", line: 2, resolved: false });
		return { t, pr, thread: thread! };
	}

	async function pushAndReview(t: TestInstance, pr: FakePullRequest, headSha: string, diff: string) {
		const pushed = t.forge.push(pr, { headSha: headSha.padEnd(40, "0"), diff });
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);
		return pushed;
	}

	it("resolves the thread of a Finding that a later push fixed", async () => {
		const { t, pr, thread } = await reviewedOnce(1);
		// The verifier finds the Finding fixed only when the follow-up names the Finding's file.
		t.verifier.followUps((earlier) => (earlier.path === FINDING.path ? "fixed" : "open"));

		await pushAndReview(t, pr, "fixed1", FIXED_DIFF);

		expect(t.forge.threads("acme/app", 1)).toMatchObject([{ id: thread.id, resolved: true }]);
		expect(t.forge.reviews("acme/app", 1)[1]!.body).toMatch(/resolved 1 thread/i);
	});

	it("keeps the thread of a Finding that the push did not fix open, and does not post it again", async () => {
		const { t, pr } = await reviewedOnce(2);
		t.verifier.followUps(() => "open");
		t.lens.replyWithFindings([FINDING]);

		const pushed = await pushAndReview(t, pr, "again2", COMMENTED_DIFF);

		expect(t.forge.threads("acme/app", 2)).toMatchObject([{ resolved: false }]);
		const second = t.forge.reviews("acme/app", 2)[1]!;
		expect(second.comments).toEqual([]);
		const check = t.forge.checks("acme/app").find((c) => c.headSha === pushed.headSha)!;
		expect(check.output!.summary).toContain('"important":1');
	});

	it("reads a developer reply that disproves a Finding, and does not report that Finding again", async () => {
		const { t, pr, thread } = await reviewedOnce(3);
		t.forge.replyToThread(thread.id, "octocat", REPLY);
		// The verifier finds the Finding disproved only when its task carries the reply. The Lens finds the same problem
		// again, and one more Finding when its task does not carry the reply.
		t.verifier.followUps((_earlier, text) => (text.includes("intended") ? "disproved" : "open"));
		t.lens.fallback((context) =>
			findingsMessageFor(
				userText(context).includes(REPLY)
					? [FINDING]
					: [FINDING, { path: "src/sum.ts", line: 3, body: "The Lens did not get the developer reply." }],
			),
		);

		const pushed = await pushAndReview(t, pr, "reply3", COMMENTED_DIFF);

		const second = t.forge.reviews("acme/app", 3)[1]!;
		expect(second.comments).toEqual([]);
		expect(second.body).toMatch(/no findings/i);
		const check = t.forge.checks("acme/app").find((c) => c.headSha === pushed.headSha)!;
		expect(check.output!.summary).toContain('"important":0');
	});

	it("does not ask again about a disproved Finding until its thread gets a new reply", async () => {
		const { t, pr, thread } = await reviewedOnce(4);
		t.forge.replyToThread(thread.id, "octocat", REPLY);
		const asked = t.verifier.followUps((_earlier, text) => (text.includes("intended") ? "disproved" : "open"));
		t.lens.fallback(() => findingsMessageFor([FINDING]));

		const first = await pushAndReview(t, pr, "reply4", COMMENTED_DIFF);
		expect(asked).toHaveLength(1);

		const second = await pushAndReview(t, first, "quiet4", FIXED_DIFF);
		expect(asked).toHaveLength(1);
		expect(t.forge.reviews("acme/app", 4)[2]!.comments).toEqual([]);
		const check = t.forge.checks("acme/app").find((c) => c.headSha === second.headSha)!;
		expect(check.output!.summary).toContain('"important":0');

		t.forge.replyToThread(thread.id, "maintainer", "Is that still true after the last push?");
		await pushAndReview(t, second, "again4", COMMENTED_DIFF);
		expect(asked).toHaveLength(2);
	});

	it("does not follow up a thread with the Finding marker that another bot or a person started", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } });
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 5 });
		// Another GitHub App and a person copy the text and the marker of a Finding.
		const copied = (body: string) => inlineComment({ path: "src/sum.ts", line: 2, severity: "important", body });
		t.forge.addReviewComment(pr, { author: "copycat[bot]", authorType: "Bot", path: "src/sum.ts", line: 2, body: copied("A bot copied this Finding.") });
		t.forge.addReviewComment(pr, { author: "octocat", path: "src/sum.ts", line: 2, body: copied("A person copied this Finding.") });
		const asked = t.verifier.followUps(() => "fixed");
		const lensTasks: string[] = [];
		t.lens.fallback((context) => {
			lensTasks.push(userText(context));
			return findingsMessageFor([]);
		});

		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(asked).toEqual([]);
		expect(t.forge.threads("acme/app", 5)).toMatchObject([{ resolved: false }, { resolved: false }]);
		expect(lensTasks.length).toBeGreaterThan(0);
		expect(lensTasks.some((task) => task.includes("copied this Finding"))).toBe(false);
	});
});


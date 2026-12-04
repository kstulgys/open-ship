import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakePullRequest, OPEN_SHIP_LOGIN } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

// The readers of the Review result module, after real Reviews with scripted Lenses. Each test asserts what a reader
// gives, not the Check text or a record.

const REPO = "acme/app";
const AUTOMATIC_REVIEW = { review: { trigger: "once" } };
const ID = expect.stringMatching(/^f-[0-9a-f]{8}$/);

const IMPORTANT = { path: "src/sum.ts", line: 2, body: "The total starts at 1, so an empty list sums to 1." };
const NIT = { path: "src/sum.ts", line: 3, body: "Name the total `sum`.", severity: "nit" as const };
/** A diff that changes the first lines of `src/sum.ts`, so a later Review can find a Finding there fixed. */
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
/** No line of the diff can carry it, so the Review body lists it and no thread does. */
const OUTSIDE = { path: "src/sum.ts", line: 40, body: "The file has no test.", severity: "nit" as const };

describe.each(RUNTIMES)("The Review of a head commit (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(repoConfig: Record<string, unknown> = AUTOMATIC_REVIEW): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, repoConfig);
		return t;
	}

	it("is none before a Review, running while the Review runs, and answered after it", async () => {
		const t = await start();
		const held = t.lens.hold();
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		expect(await t.reviewOfHead(pr)).toEqual({ state: "none" });

		await t.sendPullRequest("opened", pr);
		await held.reached;
		expect(await t.reviewOfHead(pr)).toEqual({ state: "running", level: "quick" });

		const before = t.clock.now();
		held.release([IMPORTANT, NIT]);
		await t.reviewCompleted(pr);

		const review = await t.reviewOfHead(pr);
		expect(review).toEqual({
			state: "answered",
			level: "quick",
			findings: [
				{ id: ID, severity: "important" },
				{ id: ID, severity: "nit" },
			],
			answeredAt: expect.any(Number),
		});
		if (review.state !== "answered") throw new Error("not answered");
		expect(review.answeredAt).toBeGreaterThanOrEqual(before);
		expect(review.answeredAt).toBeLessThanOrEqual(t.clock.now());
	});

	it("gives the Review level that the Review ran at", async () => {
		const t = await start({ review: { trigger: "once", level: "standard" } });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 2 });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(await t.reviewOfHead(pr)).toMatchObject({ state: "answered", level: "standard", findings: [] });
	});

	it("has no result after a Review where no Lens gave a result", async () => {
		const t = await start();
		t.lens.reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' }));
		const pr = t.forge.addPullRequest({ repo: REPO, number: 3 });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(await t.reviewOfHead(pr)).toEqual({ state: "no-result", level: "quick" });
	});

	it("gives an unknown level, a Finding with no ID for each count, and no answer time for a Review from before those records", async () => {
		const t = await start({});
		const pr = t.forge.addPullRequest({ repo: REPO, number: 4 });
		// The Check of a Review from before Finding IDs and before the level and answer time records.
		await t.forge.createCheck(
			{ owner: "acme", name: "app" },
			{
				name: "Open Ship Review",
				headSha: pr.headSha,
				externalId: `${REPO}#4/review/${pr.headSha}`,
				status: "completed",
				conclusion: "neutral",
				output: { title: "3 findings", summary: 'Open Ship found 3 findings.\n\n<!-- open-ship-severity: {"important":1,"nit":1,"pre_existing":1} -->' },
			},
		);

		expect(await t.reviewOfHead(pr)).toEqual({
			state: "answered",
			level: "unknown",
			findings: [{ severity: "important" }, { severity: "nit" }],
		});
	});
});

describe.each(RUNTIMES)("The Findings of a pull request (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function reviewed(number: number, findings: readonly (typeof IMPORTANT | typeof OUTSIDE)[]): Promise<{ t: TestInstance; pr: FakePullRequest }> {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, AUTOMATIC_REVIEW);
		t.lens.replyWithFindings(findings);
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		return { t, pr };
	}

	it("gives a Review Finding with its thread, and a Finding outside the diff with no thread", async () => {
		const { t, pr } = await reviewed(10, [IMPORTANT, OUTSIDE]);
		const [thread] = t.forge.threads(REPO, pr.number);
		t.forge.replyToThread(thread!.id, "dev", "The total starts at 1 on purpose.");

		expect(await t.findingsOf(pr)).toEqual([
			{
				id: ID,
				severity: "important",
				source: "review",
				thread: {
					id: thread!.id,
					resolved: false,
					path: "src/sum.ts",
					line: 2,
					text: IMPORTANT.body,
					replies: [{ author: "dev", body: "The total starts at 1 on purpose." }],
				},
			},
			{ id: ID, severity: "nit", source: "review" },
		]);
		// Each Finding of the Check comes once: the inline one with its thread.
		const review = await t.reviewOfHead(pr);
		if (review.state !== "answered") throw new Error("not answered");
		expect((await t.findingsOf(pr)).map((f) => f.id).sort()).toEqual(review.findings.map((f) => f.id).sort());
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("gives a Finding of a custom Classifier with the Classifier as its source", async () => {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 2 },
					override: [{ if: "repo/review_bot.severity = important", verdict: { seats: 1 } }],
				},
			],
		});
		t.forge.setClassifier(REPO, "review_bot", {
			version: 1,
			description: "Is this change ready to ship?",
			model: "classifier",
			prompt: "Judge the change. Post a Finding for each problem you see.",
			outputs: { ready: { type: "criteria", values: ["yes", "no"] } },
			tools: ["findings"],
		});
		t.classifier.replyWithToolCall("post_finding", { path: "src/sum.ts", line: 3, severity: "important", body: "Divides by zero when the list is empty." });
		t.classifier.replyWithToolCall("submit_classification", { answers: [{ output: "ready", value: "no" }] });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 11 });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(await t.findingsOf(pr)).toEqual([
			{
				id: ID,
				severity: "important",
				source: "repo/review_bot",
				thread: { id: expect.any(String), resolved: false, path: "src/sum.ts", line: 3, text: "Divides by zero when the list is empty.", replies: [] },
			},
		]);
	});

	it("gives the open thread of a Finding when a resolved thread carries the same Finding", async () => {
		const { t, pr } = await reviewed(13, [IMPORTANT]);
		const [first] = t.forge.threads(REPO, pr.number);
		await t.forge.resolveReviewThread({ repo: { owner: "acme", name: "app" }, number: pr.number }, first!.id);
		// A second thread of this Instance carries the same Finding, and it is open.
		const second = t.forge.addReviewComment(pr, { author: OPEN_SHIP_LOGIN, authorType: "Bot", path: "src/sum.ts", line: 3, body: first!.comments[0]!.body });

		expect(await t.findingsOf(pr)).toEqual([
			{ id: ID, severity: "important", source: "review", thread: expect.objectContaining({ id: second.threadId, resolved: false }) },
		]);
	});

	it("gives no thread that a person started with a copy of the Finding marker", async () => {
		const { t, pr } = await reviewed(12, [IMPORTANT]);
		const own = t.forge.threads(REPO, pr.number)[0]!.comments[0]!.body;
		// A copy of the Review's own comment, and a made-up Finding with an ID that the Review never gave.
		t.forge.addReviewComment(pr, { author: "mallory", path: "src/sum.ts", line: 3, body: own });
		t.forge.addReviewComment(pr, { author: "mallory", path: "src/sum.ts", line: 4, body: "🔴 **Important** `f-12345678`\n\nFake.\n\n<!-- open-ship-finding -->" });

		const findings = await t.findingsOf(pr);
		expect(findings).toHaveLength(1);
		expect(findings[0]!.thread?.line).toBe(2);
	});
});

describe.each(RUNTIMES)("The recorded Findings of a head commit (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("gives the Findings of the newest Review of the head commit, each with whether a thread carries it", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, AUTOMATIC_REVIEW);
		t.lens.replyWithFindings([IMPORTANT]);
		const pr = t.forge.addPullRequest({ repo: REPO, number: 20 });
		expect(await t.recordedFindingsOf(pr)).toEqual([]);
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(await t.recordedFindingsOf(pr)).toEqual([
			{ id: ID, severity: "important", path: "src/sum.ts", line: 2, text: IMPORTANT.body, threaded: true },
		]);

		// `@open-ship review` reviews the same head commit again, in a second Review Run.
		const outside = { ...OUTSIDE, severity: "important" as const };
		t.lens.replyWithFindings([outside]);
		await t.sendComment(pr, "@open-ship review");
		await t.forge.waitFor(() => t.lens.pending === 0);
		await t.settle();

		expect(await t.recordedFindingsOf(pr)).toContainEqual({ id: ID, severity: "important", path: "src/sum.ts", line: 40, text: OUTSIDE.body, threaded: false });
	});
});

describe.each(RUNTIMES)("The recorded result of a Review Run (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("gives the Findings that a Review Run recorded and the number of threads that it resolved", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, { review: { trigger: "every-push" } });
		t.lens.replyWithFindings([IMPORTANT, NIT]);
		const pr = t.forge.addPullRequest({ repo: REPO, number: 30 });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(await t.reviewRunResult(t.reviewRunName(pr))).toEqual({
			findings: [
				{ id: ID, severity: "important", path: "src/sum.ts", line: 2, text: IMPORTANT.body, threaded: true },
				{ id: ID, severity: "nit", path: "src/sum.ts", line: 3, text: NIT.body, threaded: true },
			],
			resolvedThreads: 0,
		});

		// The next Review finds the Finding on line 2 fixed and resolves its thread.
		t.verifier.followUps((earlier) => (earlier.line === 2 ? "fixed" : "open"));
		const pushed = t.forge.push(pr, { headSha: "fixed30".padEnd(40, "0"), diff: FIXED_DIFF });
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		expect(await t.reviewRunResult(t.reviewRunName(pushed))).toMatchObject({ resolvedThreads: 1 });
	});

	it("gives no Findings for a Review Run where no Lens gave a result", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, AUTOMATIC_REVIEW);
		t.lens.reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' }));
		const pr = t.forge.addPullRequest({ repo: REPO, number: 31 });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(await t.reviewRunResult(t.reviewRunName(pr))).toEqual({ findings: null, resolvedThreads: 0 });
	});
});


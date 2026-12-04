import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Browser, connectPersonalSignIn, DASHBOARD_ENV, signIn, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { findingsMessage } from "./harness/scripted-models.ts";
import { type ConfigObject, TestInstance, type TestInstanceOptions, RUNTIMES, type Runtime } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

// A Review starts on two paths: a pull request event, through the Dispatcher, and a Policy that reads
// `open-ship/code_review`, through Approvals. Both paths act the same, and a person sees the same comments and Checks.
// The Repo REPO has a Policy that reads the Review. The Repo PLAIN has no Policy, so only a pull request event starts
// its Review. A push in a Repo whose trigger is `once` starts no Review by itself, so on REPO only the Policy asks.

const REPO = "acme/app";
const PLAIN = "acme/plain";
const REVIEW_CHECK = "Open Ship Review";
const NO_RESULT = "Waiting on human review from any person (1/2)";
const PASSED = "Passed with no approval from Open Ship";

/** Two people approve a change, or one person after a clean Review. */
const READS_REVIEW = {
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

const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };

/** The diff after a push that changes the pull request, so the Review of the new head commit reuses nothing. */
const PUSHED_DIFF = `diff --git a/src/sum.ts b/src/sum.ts
index 1111111..3333333 100644
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -1,3 +1,3 @@
 export function sum(values: number[]): number {
-	return values.reduce((a, b) => a + b, 0);
+	return values.reduce((a, b) => a + b, 1);
 }
`;

let instance: TestInstance | undefined;
afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

/** An Instance with the Repos REPO and PLAIN, each with the Repo config `repoConfig`. */
async function start(repoConfig: Record<string, unknown>, options: TestInstanceOptions = {}): Promise<TestInstance> {
	const t = (instance = await startOn({
		...options,
		config: (c) => {
			c.repos.push(PLAIN);
			options.config?.(c);
		},
	}));
	t.forge.setPolicy(REPO, READS_REVIEW);
	for (const repo of [REPO, PLAIN]) t.forge.setRepoConfig(repo, repoConfig);
	return t;
}

function tips(t: TestInstance, pr: FakePullRequest): string[] {
	return t.forge
		.comments(pr.repo, pr.number)
		.map((c) => c.body)
		.filter((body) => body.includes("open-ship-tip"));
}

function reviewChecks(t: TestInstance, pr: FakePullRequest) {
	return t.forge.checks(pr.repo).filter((c) => c.headSha === pr.headSha && c.name === REVIEW_CHECK);
}

function sha(name: string): string {
	return name.padEnd(40, "0");
}

describe.each(RUNTIMES)("The draft and fork tips (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("a Policy-started Review refuses a draft with the same tip as a push-started Review, once per pull request", async () => {
		const t = await start({ review: { trigger: "once" } });
		const plain = t.forge.addPullRequest({ repo: PLAIN, number: 1, draft: true });
		await t.sendPullRequest("opened", plain);
		await t.settle(PLAIN);

		const draft = t.forge.addPullRequest({ repo: REPO, number: 2, draft: true });
		await t.sendPullRequest("synchronize", draft);
		const check = await t.approvalsCheck(draft, NO_RESULT);
		expect(check.output?.summary).toContain("`open-ship/code_review`: no result");
		const pushed = t.forge.push(draft, { headSha: sha("second2") });
		await t.sendPullRequest("synchronize", pushed);
		await t.approvalsCheck(pushed, NO_RESULT);
		await t.settle();

		expect(reviewChecks(t, draft)).toEqual([]);
		expect(tips(t, plain)).toHaveLength(1);
		expect(tips(t, draft)).toEqual(tips(t, plain));
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("a Policy-started Review refuses a fork with the same tip as a push-started Review, once per pull request", async () => {
		const t = await start({ review: { trigger: "once" } });
		const plain = t.forge.addPullRequest({ repo: PLAIN, number: 3, fork: true, author: "contributor" });
		await t.sendPullRequest("opened", plain);
		await t.settle(PLAIN);

		const fork = t.forge.addPullRequest({ repo: REPO, number: 4, fork: true, author: "contributor", headSha: sha("f00d4") });
		await t.sendPullRequest("synchronize", fork);
		await t.approvalsCheck(fork, "Waiting on a maintainer to vouch for this commit");
		// A maintainer vouches for the head commit, so the Policy reads `open-ship/code_review`.
		await t.sendComment(fork, `@open-ship approvals rerun ${fork.headSha}`);
		await t.approvalsCheck(fork, NO_RESULT);
		await t.settle();
		// A push and a second vouch evaluate the Policy again. It asks for the Review again and posts no second tip.
		const pushed = t.forge.push(fork, { headSha: sha("f00d5") });
		await t.sendPullRequest("synchronize", pushed);
		await t.approvalsCheck(pushed, "Waiting on a maintainer to vouch for this commit");
		await t.sendComment(pushed, `@open-ship approvals rerun ${pushed.headSha}`);
		await t.approvalsCheck(pushed, NO_RESULT);
		await t.settle();

		expect(reviewChecks(t, fork)).toEqual([]);
		expect(reviewChecks(t, pushed)).toEqual([]);
		expect(tips(t, plain)).toHaveLength(1);
		expect(tips(t, fork)).toEqual(tips(t, plain));
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("posts no tip on either path when the Instance config turns tips off", async () => {
		const t = await start({ review: { trigger: "once" } }, { config: (c) => (c.tips = "off") });
		const plain = t.forge.addPullRequest({ repo: PLAIN, number: 5, draft: true });
		await t.sendPullRequest("opened", plain);
		const draft = t.forge.addPullRequest({ repo: REPO, number: 6, draft: true });
		await t.sendPullRequest("synchronize", draft);
		await t.approvalsCheck(draft, NO_RESULT);
		await t.settle(PLAIN);
		await t.settle();

		expect(tips(t, plain)).toEqual([]);
		expect(tips(t, draft)).toEqual([]);
	});
});

describe.each(RUNTIMES)("A Spend limit (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	/** The Spend notices on a pull request, without the marker, which names the head commit. */
	function spendNotices(t: TestInstance, pr: FakePullRequest): string[] {
		return t.forge
			.comments(pr.repo, pr.number)
			.map((c) => c.body)
			.filter((body) => body.includes("did not start a Review"))
			.map((body) => body.split("\n\n<!--")[0]!);
	}

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("stops a Policy-started Review with the same Spend notice as a push-started Review, once per head commit", async () => {
		const t = await start({ review: { trigger: "once" }, spend_limits: { review: 0 } });
		t.now = new Date("2026-11-20T10:00:00Z");
		const plain = t.forge.addPullRequest({ repo: PLAIN, number: 1 });
		await t.sendPullRequest("opened", plain);

		// A push that the Repo config does not review: only the Policy asks for the Review.
		const pushed = t.forge.addPullRequest({ repo: REPO, number: 2 });
		await t.sendPullRequest("synchronize", pushed);
		const check = await t.approvalsCheck(pushed, NO_RESULT);
		expect(check.output?.summary).toContain("`open-ship/code_review`: no result");
		// The Policy is evaluated again on the same head commit, and posts no second notice.
		await t.sendComment(pushed, "@open-ship approvals rerun");
		await t.approvalsCheck(pushed, NO_RESULT);

		// Both paths try to start the Review of an opened pull request. The Dispatcher is done when the webhook returns.
		const opened = t.forge.addPullRequest({ repo: REPO, number: 3 });
		await t.sendPullRequest("opened", opened);
		await t.approvalsCheck(opened, NO_RESULT);

		expect(spendNotices(t, plain)).toHaveLength(1);
		expect(spendNotices(t, plain)[0]).toContain("Review Spend limit of this Repo for November 2026 is reached");
		expect(spendNotices(t, pushed)).toEqual(spendNotices(t, plain));
		expect(spendNotices(t, opened)).toEqual(spendNotices(t, plain));
		expect(reviewChecks(t, pushed)).toEqual([]);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("skips a Review that the Spend left cannot pay for with the same Skipped Check on both paths", async () => {
		const t = await start({ review: { trigger: "once" } });
		t.now = new Date("2026-11-20T10:00:00Z");
		t.lens.prices = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 };
		// One Review in each Repo gives the expected cost of one Review there.
		for (const repo of [PLAIN, REPO]) {
			const earlier = t.forge.addPullRequest({ repo, number: 100, headSha: sha("e100") });
			await t.sendPullRequest("opened", earlier);
			await t.reviewCompleted(earlier);
			const spent = t.spend.total({ month: "2026-11", repo, agent: "review" }).cost ?? 0;
			expect(spent).toBeGreaterThan(0);
			t.forge.setRepoConfig(repo, { review: { trigger: "once" }, spend_limits: { review: spent * 1.5 } });
		}
		await t.approvalsCheck(t.forge.addPullRequest({ repo: REPO, number: 100, headSha: sha("e100") }), PASSED);

		const plain = t.forge.addPullRequest({ repo: PLAIN, number: 1, headSha: sha("a1") });
		await t.sendPullRequest("opened", plain);
		await t.reviewCompleted(plain);
		const pushed = t.forge.addPullRequest({ repo: REPO, number: 2, headSha: sha("a2") });
		await t.sendPullRequest("synchronize", pushed);
		await t.approvalsCheck(pushed, NO_RESULT);
		await t.reviewCompleted(pushed);

		const skipped = { status: "completed", conclusion: "neutral", output: { title: "Skipped: Spend left is below the cost of one Review" } };
		expect(reviewChecks(t, plain)).toMatchObject([skipped]);
		expect(reviewChecks(t, pushed)).toMatchObject([skipped]);
		expect(reviewChecks(t, pushed)[0]!.output?.summary).toBe(reviewChecks(t, plain)[0]!.output?.summary);
	});
});

describe.each(RUNTIMES)("A Review subscription (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	/** Personal sign-ins on, with the fallback to the Instance Credential; every role has a model for "scripted-sub". */
	function personalSignIns(c: ConfigObject): void {
		withDashboard(c);
		c.personal_sign_ins = {};
		for (const role of ["lens", "verifier", "steward", "classifier"]) c.model_roles[role].personal = { "scripted-sub": "scripted" };
	}

	/** Sign `login` in to the dashboard and connect a "scripted-sub" sign-in with the code `login`. */
	async function connect(t: TestInstance, login: string): Promise<void> {
		t.forge.addOrgMember("acme", login);
		const { status, browser } = await signIn(t, login);
		expect(status).toBe(302);
		await connectPersonalSignIn(browser as Browser, "scripted-sub", login);
	}

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("makes the subscriber the Payer of the Review of a new head commit, also when the Policy starts it first", async () => {
		const t = await start({ review: { trigger: "once" } }, { config: personalSignIns, env: { ...DASHBOARD_ENV, ...SIGN_IN_KEY } });
		await connect(t, "alice");
		await connect(t, "bob");
		t.subscription.fallback(() => findingsMessage([]));
		const pr = t.forge.addPullRequest({ repo: REPO, number: 2, author: "bob" });
		await t.sendComment(pr, "@open-ship review always", { author: "alice" });
		await t.reviewCompleted(pr);

		// A push with no webhook yet: an Approvals evaluation that is not a push starts the Review of the new head commit.
		const pushed = t.forge.push(pr, { headSha: sha("second2"), diff: PUSHED_DIFF });
		await t.sendComment(pushed, "@open-ship approvals rerun");
		await t.approvalsCheck(pushed, PASSED);
		// The push webhook comes late and finds the Review of the head commit.
		await t.sendPullRequest("synchronize", pushed);
		await t.settle();

		expect(reviewChecks(t, pushed)).toHaveLength(1);
		expect(reviewChecks(t, pushed)[0]!.output?.summary).toContain("Paid by @alice");
		expect(t.subscription.accessTokens).toEqual(["access-alice", "access-alice"]);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("starts a Policy-started Review for a subscribed draft", async () => {
		const t = await start({ review: { trigger: "once" } });
		const draft = t.forge.addPullRequest({ repo: REPO, number: 1, draft: true });
		await t.sendComment(draft, "@open-ship review always");
		await t.reviewCompleted(draft);

		// A push with no webhook: the head commit has no Review when the Policy reads it.
		const pushed = t.forge.push(draft, { headSha: sha("second1") });
		await t.sendComment(pushed, "@open-ship approvals rerun");

		const check = await t.approvalsCheck(pushed, PASSED);
		expect(check.output?.summary).toContain("`open-ship/code_review`: pass");
		expect(reviewChecks(t, pushed)).toMatchObject([{ status: "completed" }]);
		expect(tips(t, draft)).toEqual([]);
	});
});

describe.each(RUNTIMES)("The Review trigger once (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("starts no Review on a push in a Repo with no Policy that reads the Review", async () => {
		const t = await start({ review: { trigger: "once" } });
		const opened = t.forge.addPullRequest({ repo: PLAIN, number: 1 });
		await t.sendPullRequest("opened", opened);
		await t.reviewCompleted(opened);

		const pushed = t.forge.push(opened, { headSha: sha("second1") });
		await t.sendPullRequest("synchronize", pushed);
		await t.settle(PLAIN);

		expect(reviewChecks(t, pushed)).toEqual([]);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("starts the Review of the new head commit on a push in a Repo whose Policy reads the Review", async () => {
		const t = await start({ review: { trigger: "once" } });
		const opened = t.forge.addPullRequest({ repo: REPO, number: 2 });
		await t.sendPullRequest("opened", opened);
		await t.approvalsCheck(opened, PASSED);

		const pushed = t.forge.push(opened, { headSha: sha("second2") });
		await t.sendPullRequest("synchronize", pushed);

		await t.approvalsCheck(pushed, PASSED);
		expect(reviewChecks(t, pushed)).toHaveLength(1);
	});
});


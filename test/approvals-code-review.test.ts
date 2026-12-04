import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const REVIEW_CHECK = "Open Ship Review";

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

/** A Repo config that starts one automatic Review on each pull request, and none on later pushes. */
const AUTOMATIC_REVIEW = { review: { trigger: "once" } };

describe.each(RUNTIMES)("The built-in Review Classifier open-ship/code_review (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** A Repo whose Repo config allows automatic Reviews, unless `repoConfig` says otherwise. */
	async function start(policy: Record<string, unknown>, repoConfig: Record<string, unknown> | null = AUTOMATIC_REVIEW): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, policy);
		if (repoConfig) t.forge.setRepoConfig(REPO, repoConfig);
		return t;
	}

	async function open(t: TestInstance, number: number): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	function resultsComments(t: TestInstance, pr: FakePullRequest) {
		return t.forge.comments(REPO, pr.number).filter((c) => c.body.startsWith("**Open Ship Approvals**"));
	}

	function reviewChecks(t: TestInstance, pr: FakePullRequest) {
		return t.forge.checks(REPO).filter((c) => c.headSha === pr.headSha && c.name === REVIEW_CHECK);
	}

	it("relaxes a Rule from two Seats to one after a clean Review", async () => {
		const t = await start(RELAX_ON_CLEAN_REVIEW);
		const pr = await open(t, 1);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(check.conclusion).toBe("success");
		expect(check.output?.summary).toContain("`open-ship/code_review`: pass");
		expect(reviewChecks(t, pr)).toHaveLength(1);
		expect(reviewChecks(t, pr)[0]).toMatchObject({ status: "completed", output: { title: "No findings" } });
	});

	it("starts the Review it needs on a push that the Repo config does not review by itself", async () => {
		const t = await start(RELAX_ON_CLEAN_REVIEW);
		const pr = await open(t, 8);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		const pushed = t.forge.push(pr, { headSha: "second8".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);

		await t.approvalsCheck(pushed, "Passed with no approval from Open Ship");
		expect(reviewChecks(t, pushed)).toHaveLength(1);
	});

	it("keeps the Rule's two Seats when the Review leaves an Important Finding open", async () => {
		const t = await start(RELAX_ON_CLEAN_REVIEW);
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so an empty list sums to 1." }]);
		const pr = await open(t, 2);

		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");

		expect(check.output?.summary).toContain("`open-ship/code_review`: fail");
	});

	it("passes after a Review whose only Finding is a Nit", async () => {
		const t = await start(RELAX_ON_CLEAN_REVIEW);
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1.", severity: "nit" }]);
		const pr = await open(t, 3);

		// A Nit does not fail the Review.
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
	});

	it("waits on the Review while it runs, and never passes before it ends", async () => {
		const t = await start(RELAX_ON_CLEAN_REVIEW);
		const held = t.lens.hold();
		const pr = await open(t, 4);
		await held.reached;

		const waiting = await t.approvalsCheck(pr, "Waiting on open-ship/code_review");
		expect(waiting.status).toBe("in_progress");
		expect(waiting.output?.summary).toContain("`open-ship/code_review`: running");

		held.release([]);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
	});

	it("posts one results comment with the Classifier results and the Policy state, and edits it in place", async () => {
		const t = await start(RELAX_ON_CLEAN_REVIEW);
		const held = t.lens.hold();
		const pr = await open(t, 6);
		await held.reached;
		await t.approvalsCheck(pr, "Waiting on open-ship/code_review");

		const first = resultsComments(t, pr);
		expect(first).toHaveLength(1);
		expect(first[0]!.body).toContain("Waiting on open-ship/code_review");
		expect(first[0]!.body).toContain("`open-ship/code_review`: running");
		expect(first[0]!.body).toContain("Policy mode: enforce");

		held.release([]);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.settle();

		const after = resultsComments(t, pr);
		expect(after).toHaveLength(1);
		expect(after[0]!.id).toBe(first[0]!.id);
		expect(after[0]!.body).toContain("`open-ship/code_review`: pass");
		expect(after[0]!.body).toContain("Passed with no approval from Open Ship");
	});

	it("posts no second results comment when the Instance stops right after posting the first", async () => {
		const t = await start(RELAX_ON_CLEAN_REVIEW);
		const posting = t.forge.holdNext("postComment");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 7 });
		await t.sendPullRequest("opened", pr);
		await posting.reached;

		const stopped = t.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		posting.release();
		await stopped;
		await t.boot();
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		await t.settle();

		expect(resultsComments(t, pr)).toHaveLength(1);
	});

	it("passes when another bot starts a Finding thread with a copy of the Finding marker", async () => {
		const t = await start(RELAX_ON_CLEAN_REVIEW);
		const held = t.lens.hold();
		const pr = await open(t, 9);
		await held.reached;
		t.forge.addReviewComment(pr, {
			author: "other-bot[bot]",
			authorType: "Bot",
			path: "src/sum.ts",
			line: 2,
			body: "🔴 **Important** `f-12345678`\n\nA Finding that no Review gave.\n\n<!-- open-ship-finding -->",
		});

		held.release([]);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(check.output?.summary).toContain("`open-ship/code_review`: pass");
	});

	it("starts no Review when facts settle the condition", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 1 },
					override: [{ if: "pr/files_changed > 10 AND open-ship/code_review = pass", verdict: { seats: 0 } }],
				},
			],
		});
		const opened = await open(t, 5);
		await t.approvalsCheck(opened, "Passed with no approval from Open Ship");
		await t.settle();
		// The Repo config reviews the first head commit only; the Policy decides about the second.
		const pr = t.forge.push(opened, { headSha: "second5".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pr);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		await t.settle();

		expect(reviewChecks(t, pr)).toEqual([]);
		expect(check.output?.summary).not.toContain("open-ship/code_review");
		expect(resultsComments(t, pr)).toEqual([]);
	});
});

describe.each(RUNTIMES)("open-ship/code_review when the Spend left is below the expected cost of one Review (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("has no result: the Review that the Policy starts is skipped", async () => {
		const t = (instance = await startOn());
		t.now = new Date("2026-11-20T10:00:00Z");
		t.lens.prices = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 };
		t.forge.setPolicy(REPO, RELAX_ON_CLEAN_REVIEW);
		t.forge.setRepoConfig(REPO, AUTOMATIC_REVIEW);
		const opened = t.forge.addPullRequest({ repo: REPO, number: 40 });
		await t.sendPullRequest("opened", opened);
		await t.approvalsCheck(opened, "Passed with no approval from Open Ship");
		// One Review cost `spent`, so half of it left is below the cost of one.
		const spent = t.spend.total({ month: "2026-11", repo: REPO, agent: "review" }).cost ?? 0;
		t.forge.setRepoConfig(REPO, { ...AUTOMATIC_REVIEW, spend_limits: { review: spent * 1.5 } });

		// A push that changes the diff: an unchanged diff would reuse the earlier Review, which costs nothing.
		const pr = t.forge.push(opened, { headSha: "second40".padEnd(40, "0"), diff: diffOf("src/sum.ts", "src/other.ts") });
		const lensCalls = t.lens.calls;
		await t.sendPullRequest("synchronize", pr);

		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(check.output?.summary).toContain("`open-ship/code_review`: no result");
		expect(t.lens.calls).toBe(lensCalls);
		expect(t.forge.checks(REPO).filter((c) => c.headSha === pr.headSha && c.name === REVIEW_CHECK)).toMatchObject([
			{ status: "completed", conclusion: "neutral", output: { title: "Skipped: Spend left is below the cost of one Review" } },
		]);
		const skips = t.forge.comments(REPO, 40).filter((c) => c.body.includes("did not start a Review"));
		expect(skips).toHaveLength(1);
		expect(skips[0]!.body).toContain("`spend_limits.review`");
	});
});

describe.each(RUNTIMES)("open-ship/code_review where the Repo config allows no automatic Review (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const rows: { name: string; repoConfig?: Record<string, unknown>; pr?: Partial<FakePullRequest> }[] = [
		{ name: "a Repo without a Repo config" },
		{ name: "a Repo whose Review trigger is manual", repoConfig: { review: { trigger: "manual" } } },
		{ name: "a draft pull request", repoConfig: AUTOMATIC_REVIEW, pr: { draft: true } },
	];

	for (const [index, row] of rows.entries()) {
		it(`starts no Review for ${row.name}, until a person asks for one`, async () => {
			const t = (instance = await startOn());
			t.forge.setPolicy(REPO, RELAX_ON_CLEAN_REVIEW);
			if (row.repoConfig) t.forge.setRepoConfig(REPO, row.repoConfig);
			const pr = t.forge.addPullRequest({ repo: REPO, number: 20 + index, ...row.pr });
			await t.sendPullRequest("opened", pr);

			const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
			await t.settle();
			expect(check.output?.summary).toContain("`open-ship/code_review`: no result");
			expect(t.forge.checks(REPO).filter((c) => c.headSha === pr.headSha && c.name === REVIEW_CHECK)).toEqual([]);

			await t.sendComment(pr, "@open-ship review");
			await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		});
	}

	it("starts no Review for a fork pull request after a maintainer vouches for the commit", async () => {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, RELAX_ON_CLEAN_REVIEW);
		t.forge.setRepoConfig(REPO, AUTOMATIC_REVIEW);
		const pr = t.forge.addPullRequest({ repo: REPO, number: 30, fork: true, headSha: "f00d".padEnd(40, "3") });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on a maintainer to vouch for this commit");

		await t.sendComment(pr, `@open-ship approvals rerun ${pr.headSha}`);

		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		await t.settle();
		expect(t.forge.checks(REPO).filter((c) => c.headSha === pr.headSha && c.name === REVIEW_CHECK)).toEqual([]);
	});
});

describe.each(RUNTIMES)("An Approvals Run after a Review ends (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/**
	 * Open a pull request whose Review the Repo config starts, and hold that Review. While it runs, a person approves
	 * with no webhook, so only an Approvals Run that starts after the Review ends can count the approval.
	 */
	async function openAndApproveDuringReview(t: TestInstance, number: number, waiting: string, ...paths: string[]): Promise<FakePullRequest> {
		t.forge.setRepoConfig(REPO, AUTOMATIC_REVIEW);
		const held = t.lens.hold();
		const pr = t.forge.addPullRequest({ repo: REPO, number, ...(paths.length > 0 && { diff: diffOf(...paths) }) });
		await t.sendPullRequest("opened", pr);
		await held.reached;
		await t.approvalsCheck(pr, waiting);
		t.forge.addSubmittedReview(pr, { author: "alice", state: "approved" });
		held.release([]);
		await t.reviewCompleted(pr);
		return pr;
	}

	it("starts no Approvals Run when the Policy names open-ship/code_review only in a YAML comment", async () => {
		const t = (instance = await startOn());
		t.forge.setPolicy(
			REPO,
			[
				"# A later change can relax this Rule with open-ship/code_review = pass.",
				"version: 1",
				"mode: enforce",
				"rules:",
				"  - purpose: Code changes",
				'    paths: ["**"]',
				"    verdict: { open_ship: comments, seats: 2 }",
				"",
			].join("\n"),
		);
		const waiting = "Waiting on human review from any person (1/2)";
		const pr = await openAndApproveDuringReview(t, 50, waiting);

		await t.settle();

		expect((await t.approvalsCheck(pr)).output?.title).toBe(waiting);
	});

	it("starts an Approvals Run when a Nested Policy reads open-ship/code_review through a Fragment", async () => {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: "comments", seats: 1 } }],
		});
		t.forge.setFile(
			REPO,
			"main",
			"services/billing/.open-ship/approvals.yml",
			stringify({
				version: 1,
				mode: "enforce",
				locals: { strict: { override: [{ if: "open-ship/code_review = fail", verdict: { seats: 3 } }] } },
				rules: [{ purpose: "Billing changes", paths: ["**"], verdict: { open_ship: "comments", seats: 2 }, use: ["@strict"] }],
			}),
		);
		const pr = await openAndApproveDuringReview(t, 51, "Waiting on open-ship/code_review", "services/billing/charge.ts");

		await t.approvalsCheck(pr, /^Passed/);
	});
});

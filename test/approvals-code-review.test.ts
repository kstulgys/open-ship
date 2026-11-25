import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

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

describe("The built-in Review Classifier open-ship/code_review", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: Record<string, unknown>): Promise<TestInstance> {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, policy);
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

	it("relaxes a Rule from two Seats to one after a clean Review, and starts that Review when none exists", async () => {
		// The Repo has no Repo config, so only the Policy asks for a Review.
		const t = await start(RELAX_ON_CLEAN_REVIEW);
		const pr = await open(t, 1);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(check.conclusion).toBe("success");
		expect(check.output?.summary).toContain("`open-ship/code_review`: pass");
		expect(reviewChecks(t, pr)).toHaveLength(1);
		expect(reviewChecks(t, pr)[0]).toMatchObject({ status: "completed", output: { title: "No findings" } });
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
		const pr = await open(t, 5);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		await t.settle();

		expect(reviewChecks(t, pr)).toEqual([]);
		expect(check.output?.summary).not.toContain("open-ship/code_review");
		expect(resultsComments(t, pr)).toEqual([]);
	});
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeCheck, FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

// The "Re-run all checks" button on the page of an Open Ship Check sends `check_suite.rerequested` for the check suite
// of the GitHub App. Each Open Ship Check in the suite works as its own re-run button: the Review Check as
// `@open-ship review`, the Approvals Check as `@open-ship approvals rerun`.

const REPO = "acme/app";

/** A Classifier that rates how risky a change is. */
const CHANGE_RISK = {
	version: 1,
	description: "How risky is this change to ship?",
	model: "classifier",
	prompt: "Rate how risky this change is to ship. high: it touches sign-in or billing.",
	outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
};

/** Two people approve a change, or one person when the change is not risky. */
const RELAX_ON_LOW_RISK = {
	version: 1,
	mode: "enforce",
	rules: [
		{
			purpose: "Code changes",
			paths: ["**"],
			verdict: { open_ship: "comments", seats: 2 },
			override: [{ if: "repo/change_risk <= medium", verdict: { seats: 1 } }],
		},
	],
};

const PASSED = "Passed with no approval from Open Ship";
const TWO_SEATS = "Waiting on human review from any person (1/2)";

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function reviewChecks(t: TestInstance, pr: FakePullRequest): readonly FakeCheck[] {
	return t.forge.checks(REPO).filter((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha);
}

describe.each(RUNTIMES)("Re-run all checks (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** An Instance where each pull request gets an automatic Review and an Approvals Check that reads `repo/change_risk`. */
	async function start(): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		t.forge.setPolicy(REPO, RELAX_ON_LOW_RISK);
		t.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		return t;
	}

	/** Open a pull request and wait until its Review and its Approvals Check are done. */
	async function opened(t: TestInstance, number: number): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		t.lens.replyWithFindings([]);
		t.classifier.replyWithClassification({ risk: "low" });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		await t.approvalsCheck(pr, PASSED);
		await t.settle();
		return pr;
	}

	it("starts a Review on the Review Check and runs the Classifiers of the Approvals Check again", async () => {
		const t = await start();
		const pr = await opened(t, 1);
		const [check] = reviewChecks(t, pr);
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		t.verifier.judge(() => "confirmed");
		t.classifier.replyWithClassification({ risk: "high" });

		const response = await t.sendCheckSuiteRerun(pr);
		expect(response.status).toBe(202);

		await t.approvalsCheck(pr, TWO_SEATS);
		await t.forge.waitFor((f) => f.reviews(REPO, 1).length === 2 && reviewChecks(t, pr).every((c) => c.status === "completed"));
		expect(reviewChecks(t, pr)).toMatchObject([{ id: check!.id, status: "completed", conclusion: "neutral" }]);
		expect(t.classifier.calls).toBe(2);
	});

	it("works on a fork pull request, whose suite GitHub sends with no pull requests", async () => {
		const t = await start();
		// A fork pull request gets no automatic Review: a maintainer asks for one.
		const pr = t.forge.addPullRequest({ repo: REPO, number: 2, fork: true });
		await t.sendPullRequest("opened", pr);
		t.lens.replyWithFindings([]);
		await t.sendComment(pr, "@open-ship review");
		await t.reviewCompleted(pr);
		await t.settle();
		const [check] = reviewChecks(t, pr);
		t.lens.replyWithFindings([]);

		await t.sendCheckSuiteRerun(pr);

		await t.forge.waitFor((f) => f.reviews(REPO, 2).length === 2 && reviewChecks(t, pr).every((c) => c.status === "completed"));
		expect(reviewChecks(t, pr)).toMatchObject([{ id: check!.id, status: "completed" }]);
	});

	it("starts one Review for the Review Check and the Skipped Check of one commit", async () => {
		const t = await start();
		const pr = await opened(t, 3);
		await t.forge.createCheck(
			{ owner: "acme", name: "app" },
			{
				name: "Open Ship Review",
				headSha: pr.headSha,
				externalId: `${REPO}#3/review/${pr.headSha}/skipped`,
				status: "completed",
				conclusion: "neutral",
				output: { title: "Skipped: Spend left is below the cost of one Review", summary: "Skipped." },
			},
		);
		const lensCalls = t.lens.calls;
		t.lens.replyWithFindings([]);
		t.classifier.replyWithClassification({ risk: "low" });

		await t.sendCheckSuiteRerun(pr);
		await t.forge.waitFor((f) => f.reviews(REPO, 3).length === 2);
		await t.settle();

		expect(t.forge.reviews(REPO, 3)).toHaveLength(2);
		// One Lens call for the new Review, and one for the sentinel Review of settle().
		expect(t.lens.calls).toBe(lensCalls + 2);
	});

	it("re-runs the Checks of each pull request whose head commit is the suite's commit", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const headSha = "shared1".padEnd(40, "0");
		const prs = [t.forge.addPullRequest({ repo: REPO, number: 4, headSha }), t.forge.addPullRequest({ repo: REPO, number: 5, headSha })];
		for (const pr of prs) {
			t.lens.replyWithFindings([]);
			await t.sendPullRequest("opened", pr);
			await t.reviewCompleted(pr);
		}
		await t.settle();

		t.lens.replyWithFindings([]);
		await t.sendCheckSuiteRerun(prs[0]!);

		await t.forge.waitFor(
			(f) => f.reviews(REPO, 4).length === 2 && f.reviews(REPO, 5).length === 2 && reviewChecks(t, prs[0]!).every((c) => c.status === "completed"),
		);
		// Each pull request keeps its own Review Check on the shared commit.
		expect(reviewChecks(t, prs[0]!).map((c) => c.externalId).sort()).toEqual([`${REPO}#4/review/${headSha}`, `${REPO}#5/review/${headSha}`]);
	});

	it("waits in the harness for the Review of the pull request itself, not of another pull request on the same commit", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const headSha = "shared2".padEnd(40, "0");
		const first = t.forge.addPullRequest({ repo: REPO, number: 6, headSha });
		t.lens.replyWithFindings([]);
		await t.sendPullRequest("opened", first);
		await t.reviewCompleted(first);

		const second = t.forge.addPullRequest({ repo: REPO, number: 7, headSha });
		const held = t.lens.holdStream("Reading the change.");
		await t.sendPullRequest("opened", second);
		await held.reached;
		const early = await Promise.race([t.reviewCompleted(second).then(() => "completed"), pause(300).then(() => "waiting")]);
		expect(early).toBe("waiting");

		held.release();
		await t.reviewCompleted(second);
		expect(t.forge.reviews(REPO, 7)).toHaveLength(1);
	});

	const ignored: { name: string; send: (t: TestInstance, pr: FakePullRequest) => Promise<unknown> }[] = [
		{ name: "a bot", send: (t, pr) => t.sendCheckSuiteRerun(pr, { author: "helper[bot]", authorType: "Bot" }) },
		{
			name: "a person without write access",
			send: (t, pr) => {
				t.forge.setPermission(REPO, "reader", "read");
				return t.sendCheckSuiteRerun(pr, { author: "reader" });
			},
		},
		{
			name: "the suite of a commit that is no longer the head commit",
			send: (t, pr) => {
				const old = pr.headSha;
				t.forge.push(pr, { headSha: "push3".padEnd(40, "0") });
				return t.sendCheckSuiteRerun(pr, { headSha: old });
			},
		},
		{
			name: "the suite of a closed pull request",
			send: (t, pr) => {
				t.forge.close(pr);
				return t.sendCheckSuiteRerun(pr);
			},
		},
	];
	for (const [index, row] of ignored.entries()) {
		it(`starts nothing for ${row.name}`, async () => {
			const t = await start();
			const pr = await opened(t, 10 + index);
			const lensCalls = t.lens.calls;

			await row.send(t, pr);
			await t.settle();

			expect(t.forge.reviews(REPO, pr.number)).toHaveLength(1);
			// The sentinel Review of settle() is the one more Lens call.
			expect(t.lens.calls).toBe(lensCalls + 1);
			expect(t.classifier.calls).toBe(1);
		});
	}
});

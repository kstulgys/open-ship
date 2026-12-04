import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffOf, rule } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";

describe.each(RUNTIMES)("Approvals Seats and People lists (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(rules: Record<string, unknown>[]): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules });
		return t;
	}

	async function open(t: TestInstance, number: number, fields: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, ...fields });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	it("lets the author of a pull request that a person with write access opened fill one Seat", async () => {
		const t = await start([rule("Three people", ["**"], "approves", 3)]);
		const pr = await open(t, 1, { author: "writer" });
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/3)");

		// The author's own approving review does not fill a second Seat.
		await t.sendReview(pr, { author: "writer", state: "approved" });
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, "Waiting on human review from any person (2/3)");
	});

	it("does not count the author of a pull request opened by someone without write access, or by a bot", async () => {
		const t = await start([rule("One person", ["**"], "approves", 1)]);
		t.forge.setPermission(REPO, "outsider", "read");
		const outside = await open(t, 2, { author: "outsider" });
		const bot = await open(t, 3, { author: "renovate[bot]", authorType: "Bot" });

		await t.approvalsCheck(outside, "Waiting on human review from any person (0/1)");
		await t.approvalsCheck(bot, "Waiting on human review from any person (0/1)");
	});

	it("does not count an approval from a person without write access", async () => {
		const t = await start([rule("Three people", ["**"], "approves", 3)]);
		t.forge.setPermission(REPO, "reader", "read");
		const pr = await open(t, 4);
		await t.sendReview(pr, { author: "reader", state: "approved" });
		await t.sendReview(pr, { author: "maintainer", state: "approved" });

		await t.approvalsCheck(pr, "Waiting on human review from any person (2/3)");
	});

	it("!pr/authors excludes every commit author and the opener", async () => {
		const t = await start([rule("Reviewed by others", ["**"], "approves", [{ count: 2, from: ["humans", "!pr/authors"] }])]);
		t.forge.setCommitAuthors(REPO, 5, ["octocat", "carol"]);
		const pr = await open(t, 5, { author: "octocat" });
		await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (0/2)");

		await t.sendReview(pr, { author: "octocat", state: "approved" });
		await t.sendReview(pr, { author: "carol", state: "approved" });
		await t.sendReview(pr, { author: "dave", state: "approved" });
		await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (1/2)");

		await t.sendReview(pr, { author: "erin", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");
	});

	it("fills Seats from named users, bots and pull request facts", async () => {
		const t = await start([
			rule("Named", ["**"], "approves", [
				{ count: 1, from: ["@alice"] },
				{ count: 1, from: ["bot:checker"] },
				{ count: 1, from: ["pr/opened_by"] },
			]),
		]);
		const pr = await open(t, 6);
		await t.approvalsCheck(pr, "Waiting on human review from @alice (1/3)");

		await t.sendReview(pr, { author: "alice", state: "approved" });
		await t.approvalsCheck(pr, "Waiting on human review from bot:checker (2/3)");

		await t.sendReview(pr, { author: "checker[bot]", state: "approved", authorType: "Bot" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");
	});

	it("counts a bot approval only toward a Seat whose People list names bots", async () => {
		const t = await start([rule("Anyone", ["**"], "approves", [{ count: 2, from: ["everyone"] }])]);
		const pr = await open(t, 10);
		await t.approvalsCheck(pr, "Waiting on human review from anyone (1/2)");

		await t.sendReview(pr, { author: "checker[bot]", state: "approved", authorType: "Bot" });
		await t.settle();
		await t.approvalsCheck(pr, "Waiting on human review from anyone (1/2)");
	});

	it("counts a bot approval toward a Seat whose People list names bots", async () => {
		const named = await start([rule("Bots", ["**"], "approves", [{ count: 1, from: ["humans"] }, { count: 1, from: ["bots"] }])]);
		const botPr = await open(named, 11);
		await named.sendReview(botPr, { author: "checker[bot]", state: "approved", authorType: "Bot" });
		await named.approvalsCheck(botPr, "Passed and approved by Open Ship");
	});

	it("does not let one approval fill two Seats of the same Rule", async () => {
		const t = await start([rule("Two groups", ["**"], "approves", [{ count: 1, from: ["@alice"] }, { count: 1, from: ["humans", "!pr/authors"] }])]);
		const pr = await open(t, 7);
		await t.sendReview(pr, { author: "alice", state: "approved" });
		await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (1/2)");

		await t.sendReview(pr, { author: "bob", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");
	});

	it("reads team members through the Forge once per evaluation", async () => {
		const t = await start([
			rule("Payments", ["src/payments/**"], "approves", [{ count: 1, from: ["acme/payments", "!pr/authors"] }]),
			rule("Payments API", ["src/payments/api/**"], "comments", [{ count: 1, from: ["acme/payments"] }]),
		]);
		t.forge.setTeam("acme/payments", ["erin", "frank"]);
		const pr = await open(t, 8, { diff: diffOf("src/payments/api/charge.ts") });
		await t.approvalsCheck(pr, "Waiting on human review from @acme/payments who is not an author (0/2)");
		expect(t.forge.teamReads.get("acme/payments")).toBe(1);

		await t.sendReview(pr, { author: "erin", state: "approved" });
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(t.forge.teamReads.get("acme/payments")).toBe(2);
	});

	it("counts only approvals of the head commit", async () => {
		const t = await start([rule("Two people", ["**"], "approves", 2)]);
		const pr = await open(t, 9);
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		const pushed = t.forge.push(pr, { headSha: "pushed9".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);
		await t.approvalsCheck(pushed, "Waiting on human review from any person (1/2)");
	});
});

describe.each(RUNTIMES)("Protected files (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const cases: { name: string; diff: string; head?: Record<string, string> }[] = [
		{ name: "the Policy", diff: diffOf(".open-ship/approvals.yml"), head: { ".open-ship/approvals.yml": "version: 1\nmode: enforce\nrules: []\n" } },
		{ name: "a Classifier definition", diff: diffOf(".open-ship/classifiers/risk/def.yml") },
		{ name: "REVIEW.md", diff: diffOf("src/REVIEW.md") },
		{ name: "the Steward instructions file", diff: diffOf(".open-ship/steward.md") },
		{ name: "CODEOWNERS", diff: diffOf(".github/CODEOWNERS") },
		{ name: ".gitattributes", diff: diffOf(".gitattributes") },
		{ name: ".gitmodules", diff: diffOf(".gitmodules") },
		{ name: "a symlink", diff: diffOf({ path: "src/link.ts", mode: "120000", status: "added" }) },
		{ name: "a submodule pointer", diff: diffOf({ path: "vendor/lib", mode: "160000" }) },
	];

	for (const [index, c] of cases.entries()) {
		it(`a change to ${c.name} needs a person who is not an author, whatever the Policy says`, async () => {
			const t = (instance = await startOn());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Everything is routine", ["**"], "approves")] });
			const pr = t.forge.addPullRequest({ repo: REPO, number: 20 + index, diff: c.diff });
			for (const [path, text] of Object.entries(c.head ?? {})) t.forge.setFile(REPO, pr.headSha, path, text);
			await t.sendPullRequest("opened", pr);

			const check = await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (0/1)");
			expect(check.status).toBe("in_progress");

			await t.sendReview(pr, { author: "maintainer", state: "approved" });
			await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
			expect(t.forge.approvals(REPO, pr.number)).toEqual([]);
		});
	}
});

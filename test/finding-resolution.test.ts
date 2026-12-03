import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const REPO = "acme/app";
const REVIEW_CHECK = "Open Ship Review";
const FINDING_ID = /`(f-[0-9a-f]{8})`/;

/** A Repo config that starts one automatic Review on each pull request. */
const AUTOMATIC_REVIEW = { review: { trigger: "once" } };

/** Two people approve a change, or one person when `open-ship/code_review` passes. `findings` is the Rule's `findings` key. */
function relaxOnCleanReview(findings?: Record<string, unknown>, condition = "open-ship/code_review = pass") {
	return {
		version: 1,
		mode: "enforce",
		rules: [
			{
				purpose: "Code changes",
				paths: ["**"],
				verdict: { open_ship: "comments", seats: 2 },
				override: [{ if: condition, verdict: { seats: 1 } }],
				...(findings && { findings }),
			},
		],
	};
}

const IMPORTANT = { path: "src/sum.ts", line: 2, body: "The total starts at 1, so an empty list sums to 1." };
const SECOND_IMPORTANT = { path: "src/sum.ts", line: 3, body: "The loop skips NaN checks." };
const NIT = { path: "src/sum.ts", line: 4, body: "Name the total `sum`.", severity: "nit" as const };

const TWO_SEATS = "Waiting on human review from any person (1/2)";
const ONE_SEAT = "Passed with no approval from Open Ship";

describe.each(RUNTIMES)("Finding IDs and Finding resolution (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: Record<string, unknown>): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, policy);
		t.forge.setRepoConfig(REPO, AUTOMATIC_REVIEW);
		return t;
	}

	async function open(t: TestInstance, number: number): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	/** The Finding ID that the first comment of each Finding thread shows, by the line of the thread. */
	function findingIds(t: TestInstance, pr: FakePullRequest): Map<number, string> {
		const ids = new Map<number, string>();
		for (const thread of t.forge.threads(REPO, pr.number)) {
			const id = FINDING_ID.exec(thread.comments[0]?.body ?? "")?.[1];
			if (id) ids.set(thread.line, id);
		}
		return ids;
	}

	function reviewCheck(t: TestInstance, pr: FakePullRequest) {
		return t.forge.checks(REPO).find((c) => c.headSha === pr.headSha && c.name === REVIEW_CHECK);
	}

	it("shows an ID on each posted Finding, and keeps it when the Instance restarts while it posts", async () => {
		const t = await start(relaxOnCleanReview());
		t.lens.replyWithFindings([IMPORTANT, NIT]);
		const posting = t.forge.holdNext("postReview");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", pr);
		await posting.reached;

		const stopped = t.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		posting.release();
		await stopped;
		await t.boot();
		await t.reviewCompleted(pr);

		const ids = findingIds(t, pr);
		expect(ids.size).toBe(2);
		expect(ids.get(2)).not.toBe(ids.get(4));
		// The Check that the Review completes after the restart names the same IDs as the comments posted before it.
		const summary = reviewCheck(t, pr)?.output?.summary ?? "";
		for (const id of ids.values()) expect(summary).toContain(id);
		expect(t.forge.reviews(REPO, pr.number)).toHaveLength(1);
	});
	function approvalsCheck(t: TestInstance, pr: FakePullRequest) {
		return t.forge.checks(REPO).find((c) => c.headSha === pr.headSha && c.name === "Open Ship Approvals");
	}

	function thread(t: TestInstance, pr: FakePullRequest, line: number) {
		return t.forge.threads(REPO, pr.number).find((th) => th.line === line);
	}

	function replies(t: TestInstance, pr: FakePullRequest) {
		return t.forge.comments(REPO, pr.number).filter((c) => c.body.includes("did not resolve"));
	}

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("lets a person in findings.resolution resolve Important Findings until code_review passes", async () => {
		const t = await start(relaxOnCleanReview({ resolution: ["lead"] }));
		t.lens.replyWithFindings([IMPORTANT, SECOND_IMPORTANT]);
		const pr = await open(t, 2);
		await t.approvalsCheck(pr, TWO_SEATS);
		const ids = findingIds(t, pr);

		await t.sendComment(pr, `@open-ship approvals resolve ${ids.get(2)}`, { author: "lead" });
		await t.forge.waitFor(() => thread(t, pr, 2)?.resolved === true);
		await t.settle();
		// The other Important Finding is still open.
		expect(approvalsCheck(t, pr)?.output?.title).toBe(TWO_SEATS);
		expect(thread(t, pr, 3)?.resolved).toBe(false);

		await t.sendComment(pr, `@open-ship approvals resolve ${ids.get(3)}`, { author: "lead" });

		const check = await t.approvalsCheck(pr, ONE_SEAT);
		expect(check.conclusion).toBe("success");
		expect(thread(t, pr, 3)?.resolved).toBe(true);
		expect(replies(t, pr)).toEqual([]);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("takes up to eight IDs in one Command", async () => {
		const t = await start(relaxOnCleanReview({ resolution: { "open-ship/code_review": ["lead"] } }));
		t.lens.replyWithFindings([IMPORTANT, SECOND_IMPORTANT]);
		const pr = await open(t, 3);
		await t.approvalsCheck(pr, TWO_SEATS);
		const ids = [...findingIds(t, pr).values()];

		await t.sendComment(pr, `@open-ship approvals resolve ${ids.join(" ")}`, { author: "lead" });

		await t.approvalsCheck(pr, ONE_SEAT);
	});

	const unlisted: { name: string; findings?: Record<string, unknown>; author: string }[] = [
		{ name: "a person that findings.resolution does not name", findings: { resolution: ["lead"] }, author: "dev" },
		{ name: "a person when the Rule has no findings.resolution", author: "lead" },
		{ name: "anyone when findings.resolution is nobody", findings: { resolution: "nobody" }, author: "lead" },
	];
	for (const [index, row] of unlisted.entries()) {
		// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
		it.skipIf(runtime === "alchemy")(`resolves the thread but changes no answer for ${row.name}`, async () => {
			const t = await start(relaxOnCleanReview(row.findings));
			t.lens.replyWithFindings([IMPORTANT]);
			const pr = await open(t, 10 + index);
			await t.approvalsCheck(pr, TWO_SEATS);

			await t.sendComment(pr, `@open-ship approvals resolve ${findingIds(t, pr).get(2)}`, { author: row.author });
			await t.forge.waitFor(() => thread(t, pr, 2)?.resolved === true);
			await t.settle();

			expect(approvalsCheck(t, pr)?.output?.title).toBe(TWO_SEATS);
			expect(approvalsCheck(t, pr)?.output?.summary).toContain("`open-ship/code_review`: fail");
		});
	}

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("in a Repo with no Policy, resolves the thread and replies that no Approvals result changes", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, AUTOMATIC_REVIEW);
		t.lens.replyWithFindings([IMPORTANT]);
		const pr = await open(t, 5);
		await t.reviewCompleted(pr);
		const id = findingIds(t, pr).get(2)!;

		await t.sendComment(pr, `@open-ship approvals resolve ${id}`, { author: "lead" });
		await t.forge.waitFor(() => thread(t, pr, 2)?.resolved === true);
		await t.settle();

		const texts = t.forge.comments(REPO, pr.number).filter((c) => c.body.includes(id)).map((c) => c.body);
		expect(texts).toHaveLength(1);
		expect(texts[0]).toContain("has no Approvals Policy");
		expect(texts[0]).toContain("`.open-ship/approvals.yml`");
		expect(approvalsCheck(t, pr)).toBeUndefined();
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("replies with the reason to a Command with more than eight IDs or with an unknown ID, and resolves nothing", async () => {
		const t = await start(relaxOnCleanReview({ resolution: ["lead"] }));
		t.lens.replyWithFindings([IMPORTANT]);
		const pr = await open(t, 4);
		await t.approvalsCheck(pr, TWO_SEATS);
		const id = findingIds(t, pr).get(2)!;

		await t.sendComment(pr, `@open-ship approvals resolve ${Array.from({ length: 9 }, () => id).join(" ")}`, { author: "lead" });
		await t.sendComment(pr, `@open-ship approvals resolve ${id} f-00000000`, { author: "lead" });
		await t.sendComment(pr, "@open-ship approvals resolve", { author: "lead" });
		await t.settle();

		const texts = replies(t, pr).map((c) => c.body);
		expect(texts).toHaveLength(3);
		expect(texts[0]).toContain("1 to 8 Finding IDs");
		expect(texts[0]).toContain("9");
		expect(texts[1]).toContain("`f-00000000`");
		expect(texts[1]).toContain("no Finding of this pull request");
		expect(texts[2]).toContain("1 to 8 Finding IDs");
		expect(thread(t, pr, 2)?.resolved).toBe(false);
		expect(approvalsCheck(t, pr)?.output?.title).toBe(TWO_SEATS);
	});
	const severities: { findings: (typeof IMPORTANT | typeof NIT)[]; condition: string; title: string }[] = [
		{ findings: [NIT], condition: "open-ship/code_review.severity = nit", title: ONE_SEAT },
		{ findings: [IMPORTANT, NIT], condition: "open-ship/code_review.severity = nit", title: TWO_SEATS },
		{ findings: [], condition: "open-ship/code_review.severity = none", title: ONE_SEAT },
		{ findings: [IMPORTANT], condition: "open-ship/code_review.severity > nit", title: ONE_SEAT },
		{ findings: [NIT], condition: "open-ship/code_review.severity <= nit", title: ONE_SEAT },
	];
	for (const [index, row] of severities.entries()) {
		// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
		it.skipIf(runtime === "alchemy")(`reads "${row.condition}" as ${row.title === ONE_SEAT ? "true" : "false"} after ${row.findings.length} Findings`, async () => {
			const t = await start(relaxOnCleanReview(undefined, row.condition));
			t.lens.replyWithFindings(row.findings);
			const pr = await open(t, 20 + index);

			await t.approvalsCheck(pr, row.title);
		});
	}

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("gives each Finding the People list of the first resolution set whose finding/severity matches", async () => {
		const t = await start(
			relaxOnCleanReview(
				{ resolution: [{ if: "finding/severity = nit", from: ["humans"] }, { from: ["lead"] }] },
				"open-ship/code_review.severity = none",
			),
		);
		t.lens.replyWithFindings([IMPORTANT, NIT]);
		const pr = await open(t, 30);
		await t.approvalsCheck(pr, TWO_SEATS);
		const ids = findingIds(t, pr);

		// Any person may resolve the Nit, but only @lead the Important Finding.
		await t.sendComment(pr, `@open-ship approvals resolve ${ids.get(4)} ${ids.get(2)}`, { author: "dev" });
		await t.forge.waitFor(() => thread(t, pr, 2)?.resolved === true && thread(t, pr, 4)?.resolved === true);
		await t.settle();
		expect(approvalsCheck(t, pr)?.output?.title).toBe(TWO_SEATS);

		await t.sendComment(pr, `@open-ship approvals resolve ${ids.get(2)}`, { author: "lead" });

		await t.approvalsCheck(pr, ONE_SEAT);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("refuses a Policy whose findings.resolution or finding/severity is not valid", async () => {
		const ruleWith = (extra: Record<string, unknown>) => ({ purpose: "Code", paths: ["**"], verdict: { open_ship: "comments", seats: 1 }, ...extra });
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [
				ruleWith({ findings: { resolution: [{ from: ["lead"] }, { if: "finding/severity = nit", from: ["humans"] }] } }),
				ruleWith({ if: "finding/severity = nit" }),
				ruleWith({ findings: { resolution: { "other/thing": ["lead"] } } }),
				ruleWith({ findings: { resolution: [{ if: "open-ship/code_review = pass", from: ["lead"] }, { from: ["humans"] }] } }),
				ruleWith({ override: [{ if: "open-ship/code_review.severity = bad", verdict: { seats: 0 } }] }),
			],
		});
		const pr = await open(t, 40);

		const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");

		const summary = check.output?.summary ?? "";
		expect(summary).toContain("`rules[0].findings.resolution[0]`: only the last set may leave out if");
		expect(summary).toContain("`rules[0].findings.resolution[1]`: the last set has no if");
		expect(summary).toContain("`rules[1].if`: finding/severity is read only in the if of a findings.resolution set");
		expect(summary).toContain("`rules[2].findings.resolution.other/thing`: \"other/thing\" is not a Classifier");
		expect(summary).toContain("`rules[3].findings.resolution[0].if`: reads a Classifier");
		expect(summary).toContain("`rules[4].override[0].if`: open-ship/code_review.severity is none, nit or important");
	});
});


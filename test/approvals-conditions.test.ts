import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { diffOf, type DiffEntry, rule } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const HELD = "Held by a policy rule";
const APPROVED = "Passed and approved by Open Ship";

/** One pull request that a condition reads. Each field changes one fact; the rest stay at their defaults. */
interface Case {
	readonly name: string;
	/** The `if` of a Rule that blocks: a true condition holds the pull request, a false one lets Open Ship approve. */
	readonly if: string | boolean;
	readonly expected: boolean;
	readonly files?: readonly DiffEntry[];
	/** The paths of the Rule with the condition (default every file). */
	readonly paths?: readonly string[];
	readonly author?: string;
	readonly commitAuthors?: readonly string[];
	readonly approvedBy?: readonly string[];
	readonly baseRef?: string;
}

const TWO_FILES: DiffEntry[] = ["src/a.ts", "docs/b.md"];

const cases: Case[] = [
	{ name: "= on a count", if: "pr/files_changed = 2", expected: true },
	{ name: "= on a count that differs", if: "pr/files_changed = 3", expected: false },
	{ name: "!=", if: "pr/files_changed != 2", expected: false },
	{ name: "<", if: "pr/files_changed < 3", expected: true },
	{ name: "< at the limit", if: "pr/files_changed < 2", expected: false },
	{ name: "<=", if: "pr/files_changed <= 2", expected: true },
	{ name: ">", if: "pr/files_changed > 2", expected: false },
	{ name: ">=", if: "pr/files_changed >= 2", expected: true },
	{ name: "files added", if: "pr/files_added = 1", expected: true, files: ["src/a.ts", { path: "src/new.ts", status: "added" }] },
	{ name: "files removed", if: "pr/files_removed >= 1", expected: false },
	{ name: "diff lines", if: "pr/diff_lines > 3", expected: true },
	{ name: "the Rule's own files", if: "rule/files_changed = 1", expected: true, paths: ["src/**"] },
	{ name: "a count against another count", if: "pr/files_changed > rule/files_changed", expected: true, paths: ["src/**"] },
	{ name: "AND with one false side", if: "pr/files_changed = 2 AND pr/diff_lines < 3", expected: false },
	{ name: "AND with true sides", if: "pr/files_changed = 2 AND pr/diff_lines = 4 AND pr/files_added = 0", expected: true },
	{ name: "OR with one true side", if: "pr/files_changed = 9 OR pr/diff_lines = 4", expected: true },
	{ name: "OR with false sides", if: "pr/files_changed = 9 OR pr/diff_lines = 9", expected: false },
	{ name: "parentheses that mix AND and OR", if: "(pr/files_changed = 9 OR pr/files_changed = 2) AND pr/base = 'main'", expected: true },
	{ name: "nested parentheses", if: "((pr/files_changed = 9) OR (pr/files_changed = 8 OR pr/diff_lines = 4))", expected: true },
	{ name: "a base branch pattern", if: "pr/base = 'release/**'", expected: true, baseRef: "release/1.2" },
	{ name: "a list of base branch patterns with !=", if: "pr/base != ['main', 'develop']", expected: false },
	{ name: "ANY author in a list", if: "ANY pr/authors = bots", expected: true, commitAuthors: ["octocat", "renovate[bot]"] },
	{ name: "ALL authors in a list", if: "ALL pr/authors = bots", expected: false, commitAuthors: ["octocat", "renovate[bot]"] },
	{ name: "ALL authors outside a list", if: "ALL pr/authors != 'mallory'", expected: true },
	{ name: "ANY author outside a list", if: "ANY pr/authors != [octocat, 'dev']", expected: false, commitAuthors: ["dev"] },
	{ name: "the opener", if: "pr/opened_by = 'octocat'", expected: true },
	{ name: "the opener in a team", if: "pr/opened_by = acme/payments", expected: true, author: "payer" },
	{ name: "the opener not in a team", if: "pr/opened_by != acme/payments", expected: true },
	{ name: "ANY approver", if: "ANY pr/approved_by = 'maintainer'", expected: true, approvedBy: ["maintainer"] },
	{ name: "ALL approvers", if: "ALL pr/approved_by = acme/payments", expected: false, approvedBy: ["maintainer", "payer"] },
	{ name: "no approver", if: "pr/approved_by = empty", expected: true },
	{ name: "an author is never an approver", if: "pr/approved_by != empty", expected: false, approvedBy: ["octocat"] },
	{ name: "the constant true", if: true, expected: true },
	{ name: "the constant false", if: false, expected: false },
];

describe.each(RUNTIMES)("Rule conditions (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let t: TestInstance;
	let number = 100;
	beforeAll(async () => {
		t = await startOn();
		t.forge.setTeam("acme/payments", ["payer"]);
	});
	afterAll(async () => {
		await t.close();
	});

	async function open(fields: Partial<FakePullRequest>, approvedBy: readonly string[] = [], commitAuthors?: readonly string[]) {
		const pr = t.forge.addPullRequest({ repo: REPO, number: ++number, ...fields });
		if (commitAuthors) t.forge.setCommitAuthors(REPO, pr.number, commitAuthors);
		for (const author of approvedBy) t.forge.addSubmittedReview(pr, { author, state: "approved" });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	for (const c of cases) {
		it(`reads ${c.name}: ${String(c.if)}`, async () => {
			t.forge.setPolicy(REPO, {
				version: 1,
				mode: "enforce",
				rules: [
					rule("Routine", ["**"], "approves"),
					{ purpose: "Held on a condition", paths: c.paths ?? ["**"], if: c.if, verdict: { open_ship: "blocks" } },
				],
			});
			const pr = await open(
				{
					diff: diffOf(...(c.files ?? TWO_FILES)),
					...(c.author !== undefined && { author: c.author }),
					...(c.baseRef !== undefined && { baseRef: c.baseRef }),
				},
				c.approvedBy,
				c.commitAuthors,
			);
			const check = await t.approvalsCheck(pr, c.expected ? HELD : APPROVED);
			expect(check.conclusion).toBe(c.expected ? "failure" : "success");
		});
	}

	it("fails the Check when a Rule covers a file but its condition is false and no other Rule applies", async () => {
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Large changes", paths: ["src/**"], if: "pr/files_changed > 10", verdict: { open_ship: "comments", seats: 1 } }],
		});
		const pr = await open({ diff: diffOf("src/a.ts") });
		const check = await t.approvalsCheck(pr, "No rule applies to src/a.ts");
		expect(check.conclusion).toBe("failure");
	});

	const refused = [
		{ name: "a condition longer than 4,096 characters", if: Array(400).fill("pr/files_changed = 1").join(" OR "), says: /4096 characters/ },
		{ name: "more than 8 levels of parentheses", if: `${"(".repeat(9)}pr/files_changed = 1${")".repeat(9)}`, says: /8 levels of parentheses/ },
		{ name: "AND and OR on one level", if: "pr/files_changed = 1 AND pr/diff_lines = 2 OR pr/files_added = 0", says: /parentheses/ },
		{ name: "pr/authors without ANY or ALL", if: "pr/authors = bots", says: /ANY or ALL/ },
		{ name: "ANY before a fact that is one value", if: "ANY pr/opened_by = bots", says: /ANY or ALL/ },
		{ name: "an unknown fact", if: "pr/title = 'x'", says: /unknown fact/ },
		{ name: "a text where a number belongs", if: "pr/files_changed > many", says: /number/ },
		{ name: "an operator that the fact does not take", if: "pr/base < 'main'", says: /takes only = and !=/ },
		{ name: "a Review result other than pass or fail", if: "open-ship/code_review = maybe", says: /pass or fail/ },
		{ name: "text after the condition", if: "pr/files_changed = 1 pr/diff_lines = 2", says: /AND or OR/ },
	];
	for (const c of refused) {
		it(`refuses a Policy with ${c.name}`, async () => {
			t.forge.setPolicy(REPO, {
				version: 1,
				mode: "enforce",
				rules: [{ purpose: "Conditional", paths: ["**"], if: c.if, verdict: { open_ship: "approves" } }],
			});
			const pr = await open({ diff: diffOf("src/a.ts") });
			const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
			expect(check.output?.summary).toMatch(/rules\[0\]\.if/);
			expect(check.output?.summary).toMatch(c.says);
		});
	}

	it("refuses more than 16 overrides on one Rule", async () => {
		const override = Array.from({ length: 17 }, () => ({ if: "pr/files_changed = 1", verdict: { seats: 0 } }));
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Many overrides", paths: ["**"], verdict: { open_ship: "comments", seats: 1 }, override }],
		});
		const pr = await open({ diff: diffOf("src/a.ts") });
		const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
		expect(check.output?.summary).toMatch(/rules\[0\]\.override.*16/);
	});
});

describe.each(RUNTIMES)("Rule overrides (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let t: TestInstance;
	let number = 300;
	beforeAll(async () => {
		t = await startOn();
	});
	afterAll(async () => {
		await t.close();
	});

	const policy = {
		version: 1,
		mode: "enforce",
		rules: [
			{
				purpose: "Code",
				paths: ["**"],
				verdict: { open_ship: "comments", seats: 2 },
				override: [
					{ if: "pr/files_changed > 5", verdict: { open_ship: "blocks" } },
					{ if: "pr/files_changed = 1", verdict: { seats: 1 } },
					{ if: "pr/files_changed <= 2", verdict: { open_ship: "approves", seats: 0 } },
				],
			},
		],
	};

	async function open(files: DiffEntry[]) {
		t.forge.setPolicy(REPO, policy);
		const pr = t.forge.addPullRequest({ repo: REPO, number: ++number, diff: diffOf(...files) });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	it("takes the first override that is true, and its fields replace the Rule's", async () => {
		// One file: the second override (seats 1, filled by the opener) wins over the third, and open_ship stays comments.
		const pr = await open(["src/a.ts"]);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(t.forge.approvals(REPO, pr.number)).toEqual([]);
	});

	it("reads on when an override is false", async () => {
		const pr = await open(["src/a.ts", "src/b.ts"]);
		await t.approvalsCheck(pr, APPROVED);
	});

	it("keeps the Rule's own Verdict when no override is true", async () => {
		const pr = await open(["a", "b", "c"].map((n) => `src/${n}.ts`));
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
	});

	it("can make a Rule stricter", async () => {
		const pr = await open(["a", "b", "c", "d", "e", "f"].map((n) => `src/${n}.ts`));
		await t.approvalsCheck(pr, HELD);
	});
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf, rule } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";

describe.each(RUNTIMES)("Approvals path syntax and People lists (%s)", (runtime) => {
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

	const owner = [{ count: 1, from: ["@owner"] }];

	it("matches {a,b} alternatives", async () => {
		const t = await start([rule("Apps", ["src/{web,api}/**"], "approves", owner)]);
		const cases: [string, boolean][] = [
			["src/web/a.ts", true],
			["src/api/deep/b.ts", true],
			["src/cli/c.ts", false],
			["src/webapi/d.ts", false],
		];
		for (const [i, [path, matches]] of cases.entries()) {
			const pr = await open(t, i + 1, { diff: diffOf(path) });
			await t.approvalsCheck(pr, matches ? "Waiting on human review from @owner (0/1)" : "Nothing to check: no rule covers a changed file");
		}
	});

	it("matches [ab], [a-z] and [!a] sets inside one folder name", async () => {
		const t = await start([
			rule("Sets", ["src/[ab]*.ts", "lib/v[0-9].ts", "bin/[!x]y"], "approves", owner),
		]);
		const cases: [string, boolean][] = [
			["src/alpha.ts", true],
			["src/beta.ts", true],
			["src/gamma.ts", false],
			["src/a/b.ts", false],
			["lib/v7.ts", true],
			["lib/vx.ts", false],
			["bin/ay", true],
			["bin/xy", false],
			["bin//y", false],
		];
		for (const [i, [path, matches]] of cases.entries()) {
			const pr = await open(t, i + 1, { diff: diffOf(path) });
			await t.approvalsCheck(pr, matches ? "Waiting on human review from @owner (0/1)" : "Nothing to check: no rule covers a changed file");
		}
	});

	it("takes nobody as a People list entry that fills no Seat", async () => {
		const t = await start([rule("Frozen", ["**"], "approves", [{ count: 1, from: ["nobody"] }])]);
		const pr = await open(t, 1);
		await t.sendReview(pr, { author: "maintainer", state: "approved" });

		await t.approvalsCheck(pr, "Waiting on human review from nobody (0/1)");
		expect(t.forge.approvals(REPO, 1)).toEqual([]);
	});
});

describe.each(RUNTIMES)("The Policy file name (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const YAML = ".open-ship/approvals.yaml";

	it("is read as approvals.yaml when approvals.yml does not exist", async () => {
		const t = (instance = await startOn());
		t.forge.setFile(REPO, "main", YAML, "version: 1\nmode: enforce\nrules: [{ purpose: All, paths: ['**'], verdict: { open_ship: blocks } }]\n");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", pr);

		await t.approvalsCheck(pr, "Held by a policy rule");
	});

	it("is approvals.yml when both files exist", async () => {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("All", ["**"], "approves")] });
		t.forge.setFile(REPO, "main", YAML, "version: 1\nmode: enforce\nrules: [{ purpose: All, paths: ['**'], verdict: { open_ship: blocks } }]\n");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 2 });
		await t.sendPullRequest("opened", pr);

		await t.approvalsCheck(pr, "Passed and approved by Open Ship");
	});

	it("treats approvals.yaml as a protected file and checks a change to it", async () => {
		const t = (instance = await startOn());
		t.forge.setFile(REPO, "main", YAML, "version: 1\nmode: enforce\nrules: [{ purpose: All, paths: ['**'], verdict: { open_ship: approves } }]\n");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 3, diff: diffOf(YAML) });
		t.forge.setFile(REPO, pr.headSha, YAML, "version: 2\n");
		await t.sendPullRequest("opened", pr);

		await t.approvalsCheck(pr, "This change breaks a policy file");
		const [comment] = t.forge.comments(REPO, 3);
		expect(comment!.body).toContain(YAML);

		const fixed = t.forge.push(pr, { headSha: "fixed3".padEnd(40, "0") });
		t.forge.setFile(REPO, fixed.headSha, YAML, "version: 1\nmode: enforce\nrules: [{ purpose: All, paths: ['**'], verdict: { open_ship: approves } }]\n");
		await t.sendPullRequest("synchronize", fixed);
		await t.approvalsCheck(fixed, "Waiting on human review from any person who is not an author (0/1)");
	});
});

describe.each(RUNTIMES)("Policy limits (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const POLICY = ".open-ship/approvals.yml";
	const many = <T,>(n: number, item: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => item(i));
	const policy = (rules: unknown[]) => stringify({ version: 1, mode: "enforce", rules });
	const one = (fields: Record<string, unknown>) => policy([{ ...rule("All", ["**"], "approves"), ...fields }]);
	const from = (list: string[]) => one({ verdict: { open_ship: "approves", seats: [{ count: 1, from: list }] } });

	const rows: { name: string; text: string; error: RegExp }[] = [
		{
			name: "a file over 448 KiB",
			text: `${one({})}# ${"x".repeat(448 * 1024)}\n`,
			error: /The file: is 458,\d{3} bytes; a Policy file may be at most 448 KiB/,
		},
		{ name: "513 Rules", text: policy(many(513, (i) => rule(`Rule ${i}`, ["**"], "approves"))), error: /`rules`: has 513 Rules; a Policy may have at most 512/ },
		{
			name: "257 path patterns",
			text: one({ paths: many(257, (i) => `src/${i}/**`) }),
			error: /`rules\[0\]\.paths`: has 257 patterns; a Rule may have at most 256/,
		},
		{
			name: "1,025 People list entries",
			text: from(many(1025, (i) => `user${i}`)),
			error: /`rules\[0\]\.verdict\.seats\[0\]\.from`: has 1025 entries; a People list may have at most 1,024/,
		},
		{
			name: "a purpose of 1,001 characters",
			text: one({ purpose: "p".repeat(1001) }),
			error: /`rules\[0\]\.purpose`: has 1001 characters; a purpose may have at most 1,000/,
		},
		{
			name: "17 Seats",
			text: one({ verdict: { open_ship: "approves", seats: 17 } }),
			error: /`rules\[0\]\.verdict\.seats`: asks for 17 Seats; a seats value may ask for at most 16/,
		},
		{
			name: "9 sets in one seats",
			text: one({ verdict: { open_ship: "approves", seats: many(9, () => ({ count: 1, from: ["humans"] })) } }),
			error: /`rules\[0\]\.verdict\.seats`: has 9 sets; a seats value may have at most 8/,
		},
		{
			name: "11 teams in one People list",
			text: from(many(11, (i) => `acme/team${i}`)),
			error: /`rules\[0\]\.verdict\.seats\[0\]\.from`: names 11 teams; a People list may name at most 10/,
		},
		{
			name: "a nested {...} path pattern",
			text: one({ paths: ["src/{a,{b,c}}/**"] }),
			error: /`rules\[0\]\.paths\[0\]`: must not put \{\.\.\.\} inside \{\.\.\.\}/,
		},
		{
			name: "a [ with no ] path pattern",
			text: one({ paths: ["src/[ab/c.ts"] }),
			error: /`rules\[0\]\.paths\[0\]`: has a \[ with no \] in the same folder name/,
		},
	];

	for (const [index, row] of rows.entries()) {
		it(`refuses a Policy with ${row.name}`, async () => {
			const t = (instance = await startOn());
			const pr = t.forge.addPullRequest({ repo: REPO, number: index + 1, diff: diffOf(POLICY) });
			t.forge.setFile(REPO, pr.headSha, POLICY, row.text);
			await t.sendPullRequest("opened", pr);
			await t.forge.waitFor((f) => f.comments(REPO, index + 1).length > 0);

			expect(t.forge.comments(REPO, index + 1)[0]!.body).toMatch(row.error);
		});
	}

	it("accepts a Policy at each limit", async () => {
		const t = (instance = await startOn());
		const atLimits = policy([
			{
				purpose: "p".repeat(1000),
				paths: many(256, (i) => `src/${i}/**`),
				verdict: {
					open_ship: "approves",
					seats: [
						{ count: 9, from: [...many(10, (i) => `acme/team${i}`), ...many(1014, (i) => `user${i}`)] },
						...many(7, () => ({ count: 1, from: ["humans"] })),
					],
				},
			},
			...many(511, (i) => rule(`Rule ${i}`, ["docs/**"], "approves")),
		]);
		t.forge.setPolicy(REPO, atLimits);
		const pr = t.forge.addPullRequest({ repo: REPO, number: 50, diff: diffOf("src/1/a.ts") });
		await t.sendPullRequest("opened", pr);

		await t.approvalsCheck(pr, /^Waiting on human review/);
	});
});

describe.each(RUNTIMES)("Very large pull requests (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(rules: Record<string, unknown>[], mode = "enforce"): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, { version: 1, mode, rules });
		return t;
	}

	async function open(t: TestInstance, number: number, fields: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, ...fields });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	const notAuthor = [{ count: 1, from: ["humans", "!pr/authors"] }];

	it("fails a pull request with 2,000 or more changed files", async () => {
		const t = await start([rule("Routine", ["**"], "approves")]);
		const large = await open(t, 1, { changedFiles: 2000 });
		const below = await open(t, 2, { changedFiles: 1999 });

		const check = await t.approvalsCheck(large, "Change too large to evaluate");
		expect(check.conclusion).toBe("failure");
		expect(check.output?.summary).toMatch(/2,000/);
		expect(t.forge.approvals(REPO, 1)).toEqual([]);
		await t.approvalsCheck(below, "Passed and approved by Open Ship");
	});

	it("is neutral in Observe mode", async () => {
		const t = await start([rule("Routine", ["**"], "approves")], "observe");
		const large = await open(t, 3, { changedFiles: 5000 });

		const check = await t.approvalsCheck(large, "(observe mode) Change too large to evaluate");
		expect(check.conclusion).toBe("neutral");
	});

	it("fails a pull request with more than 250 commits when a Rule that applies reads !pr/authors", async () => {
		const t = await start([rule("Source", ["src/**"], "approves", notAuthor), rule("Docs", ["docs/**"], "approves", 2)]);
		const many = await open(t, 4, { commits: 251, diff: diffOf("src/a.ts") });
		const fewer = await open(t, 5, { commits: 250, diff: diffOf("src/a.ts") });
		const other = await open(t, 6, { commits: 251, diff: diffOf("docs/a.md") });

		const check = await t.approvalsCheck(many, "Too many commits to tell who wrote it");
		expect(check.conclusion).toBe("failure");
		expect(check.output?.summary).toMatch(/251 commits/);
		await t.approvalsCheck(fewer, "Waiting on human review from any person who is not an author (0/1)");
		await t.approvalsCheck(other, "Waiting on human review from any person (1/2)");
	});

	it("fails a pull request with more than 250 commits that changes a protected file", async () => {
		const t = await start([rule("Routine", ["**"], "approves")]);
		const pr = await open(t, 7, { commits: 300, diff: diffOf("CODEOWNERS") });

		await t.approvalsCheck(pr, "Too many commits to tell who wrote it");
	});
});

describe.each(RUNTIMES)("Withheld (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const WITHHELD = "Withheld: another open pull request has the same head commit";
	const SHARED = "shared".padEnd(40, "0");

	async function twoWithOneHead(mode = "enforce") {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, { version: 1, mode, rules: [rule("Routine", ["**"], "approves")] });
		const first = t.forge.addPullRequest({ repo: REPO, number: 1, headSha: SHARED, headRef: "one" });
		await t.sendPullRequest("opened", first);
		await t.approvalsCheck(first, mode === "enforce" ? "Passed and approved by Open Ship" : "(observe mode) Passed and approved by Open Ship");
		const second = t.forge.addPullRequest({ repo: REPO, number: 2, headSha: SHARED, headRef: "two" });
		await t.sendPullRequest("opened", second);
		return { t, first, second };
	}

	it("withholds both pull requests that share a head commit, and Open Ship approves neither", async () => {
		const { t, first, second } = await twoWithOneHead();

		const checks = await Promise.all([t.approvalsCheck(first, WITHHELD), t.approvalsCheck(second, WITHHELD)]);
		for (const check of checks) expect(check.conclusion).toBe("neutral");
		expect(t.forge.approvals(REPO, 1)).toMatchObject([{ state: "dismissed", commitId: SHARED }]);
		expect(t.forge.approvals(REPO, 2)).toEqual([]);
	});

	it("withholds in Observe mode with the same title", async () => {
		const { t, first, second } = await twoWithOneHead("observe");

		await t.approvalsCheck(first, WITHHELD);
		await t.approvalsCheck(second, WITHHELD);
	});

	it("evaluates the other pull request again when one closes", async () => {
		const { t, first, second } = await twoWithOneHead();
		await t.approvalsCheck(first, WITHHELD);
		await t.approvalsCheck(second, WITHHELD);

		await t.sendPullRequest("closed", t.forge.close(second));

		await t.approvalsCheck(first, "Passed and approved by Open Ship");
		expect(t.forge.approvals(REPO, 1).filter((a) => a.state === "approved")).toHaveLength(1);
	});

	it("evaluates the other pull request again when one gets a new head commit", async () => {
		const { t, first, second } = await twoWithOneHead();
		await t.approvalsCheck(first, WITHHELD);
		await t.approvalsCheck(second, WITHHELD);

		const pushed = t.forge.push(second, { headSha: "pushed".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);

		await t.approvalsCheck(pushed, "Passed and approved by Open Ship");
		await t.approvalsCheck(first, "Passed and approved by Open Ship");
	});

	it("fetches the diff once in the Approvals Run of a Withheld pull request", async () => {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
		const first = t.forge.addPullRequest({ repo: REPO, number: 1, headSha: SHARED, headRef: "one" });
		await t.sendPullRequest("opened", first);
		await t.approvalsCheck(first, "Passed and approved by Open Ship");
		const second = t.forge.addPullRequest({ repo: REPO, number: 2, headSha: SHARED, headRef: "two" });
		// This event starts an Approvals Run and no other read of the diff.
		await t.sendPullRequest("ready_for_review", second);
		await t.approvalsCheck(second, WITHHELD);
		await t.approvalsCheck(first, WITHHELD);
		await t.settle();

		expect(t.forge.diffFetches(REPO, 2)).toBe(1);
	});

	it("fetches the diff once in the Approvals Run of a pull request that is alone", async () => {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		// This event starts an Approvals Run and no other read of the diff.
		await t.sendPullRequest("ready_for_review", pr);
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");
		await t.settle();

		expect(t.forge.diffFetches(REPO, 1)).toBe(1);
	});
});

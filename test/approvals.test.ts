import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { diffOf, rule } from "./harness/approvals.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const POLICY = ".open-ship/approvals.yml";

describe.each(RUNTIMES)("Approvals (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: string | Record<string, unknown>): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, policy);
		return t;
	}

	async function open(t: TestInstance, number: number, fields: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, ...fields });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	it("in Observe mode reports what the Policy asks for, ends neutral and never approves", async () => {
		const t = await start({ version: 1, mode: "observe", rules: [rule("Every change needs two people", ["**"], "approves", 2)] });
		const pr = await open(t, 1);

		const check = await t.approvalsCheck(pr);

		expect(check.status).toBe("completed");
		expect(check.conclusion).toBe("neutral");
		expect(check.output?.title).toBe("(observe mode) Waiting on human review from any person (1/2)");
		expect(t.forge.approvals(REPO, 1)).toEqual([]);
	});

	it("approves when every Seat is filled, and dismisses that approval on the next push", async () => {
		const t = await start({ version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
		const pr = await open(t, 2);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(t.forge.approvals(REPO, 2)).toEqual([]);

		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		const check = await t.approvalsCheck(pr, "Passed and approved by Open Ship");
		expect(check.conclusion).toBe("success");
		expect(t.forge.approvals(REPO, 2)).toMatchObject([{ state: "approved", commitId: pr.headSha }]);

		const pushed = t.forge.push(pr, { headSha: "second2".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);
		const next = await t.approvalsCheck(pushed, "Waiting on human review from any person (1/2)");
		expect(next.status).toBe("in_progress");
		const [first, ...rest] = t.forge.approvals(REPO, 2);
		expect(rest).toEqual([]);
		expect(first).toMatchObject({ state: "dismissed", commitId: pr.headSha });
		expect(first!.dismissMessage).toMatch(/new commit/);
	});

	it("does not post its approval twice when the Instance stops right after posting it", async () => {
		const t = await start({ version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 3 });
		const posting = t.forge.holdNext("postApproval");
		await t.sendPullRequest("opened", pr);
		await posting.reached;

		const stopped = t.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		posting.release();
		await stopped;
		await t.boot();
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		expect(t.forge.approvals(REPO, 3)).toHaveLength(1);
		expect(t.forge.checks(REPO).filter((c) => c.name === "Open Ship Approvals")).toHaveLength(1);
	});

	it("gives a Repo without a Policy on the default branch no Approvals Check", async () => {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("All", ["**"], "approves")] }, "feature-4");
		const pr = await open(t, 4);
		await t.settle();

		expect(t.forge.checks(REPO).filter((c) => c.name === "Open Ship Approvals")).toEqual([]);
	});

	it("reads the Policy from the default branch, not from the base branch of the pull request", async () => {
		const t = (instance = await startOn());
		t.forge.setDefaultBranch(REPO, "trunk");
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("All", ["**"], "blocks")] }, "trunk");
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("All", ["**"], "approves")] }, "release");
		const pr = await open(t, 5, { baseRef: "release" });

		await t.approvalsCheck(pr, "Held by a policy rule");
	});

	it("holds a pull request when a file with a non-ASCII path falls under a blocking Rule", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [rule("Docs", ["docs/**"], "approves"), rule("Frozen", ["src/**"], "blocks")],
		});
		const pr = await t.forge.addGitPullRequest(
			{ repo: REPO, number: 8 },
			{ base: { "docs/a.md": "old\n", "src/über.ts": "old\n" }, head: { "docs/a.md": "new\n", "src/über.ts": "new\n" } },
		);
		expect(pr.diff).toContain('"a/src/\\303\\274ber.ts"');
		await t.sendPullRequest("opened", pr);

		await t.approvalsCheck(pr, "Held by a policy rule");
		expect(t.forge.approvals(REPO, 8)).toEqual([]);
	});

	it("matches paths with globs and ! exclusions", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [rule("Source", ["src/**", "!src/generated/**"], "approves", [{ count: 1, from: ["@owner"] }])],
		});
		const generated = await open(t, 6, { diff: diffOf("src/generated/api.ts", "README.md") });
		const source = await open(t, 7, { diff: diffOf("src/deep/folder/a.ts") });

		await t.approvalsCheck(generated, "Nothing to check: no rule covers a changed file");
		await t.approvalsCheck(source, "Waiting on human review from @owner (0/1)");
	});
});

describe.each(RUNTIMES)("Approvals Check titles (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	type Row = {
		readonly name: string;
		readonly rules?: readonly Record<string, unknown>[];
		/** Raw text of the default branch Policy, in place of `rules`. */
		readonly policyText?: (mode: string) => string;
		readonly pr?: Partial<FakePullRequest>;
		readonly prepare?: (t: TestInstance, pr: FakePullRequest) => void;
		readonly after?: (t: TestInstance, pr: FakePullRequest) => Promise<unknown>;
		readonly title: string;
		readonly status: "in_progress" | "completed";
		readonly conclusion?: "success" | "failure";
		readonly approves?: boolean;
	};

	const rows: Row[] = [
		{
			name: "waiting on human review (N/M)",
			rules: [rule("Two people", ["**"], "approves", 2)],
			title: "Waiting on human review from any person (1/2)",
			status: "in_progress",
		},
		{
			name: "changes requested",
			rules: [rule("One person", ["**"], "approves", 1)],
			after: (t, pr) => t.sendReview(pr, { author: "bob", state: "changes_requested" }),
			title: "Changes requested by @bob",
			status: "completed",
			conclusion: "failure",
		},
		{
			name: "held by a policy rule",
			rules: [rule("Docs", ["docs/**"], "approves"), rule("Frozen", ["src/**"], "blocks")],
			pr: { diff: diffOf("docs/a.md", "src/b.ts") },
			title: "Held by a policy rule",
			status: "completed",
			conclusion: "failure",
		},
		{
			name: "nothing ran (no file is covered)",
			rules: [rule("Docs", ["docs/**"], "approves")],
			title: "Nothing to check: no rule covers a changed file",
			status: "completed",
			conclusion: "success",
		},
		{
			name: "passed with no approval from Open Ship (comments)",
			rules: [rule("Source", ["**"], "comments", 1)],
			title: "Passed with no approval from Open Ship",
			status: "completed",
			conclusion: "success",
		},
		{
			name: "passed with no approval from Open Ship (a file no rule covers)",
			rules: [rule("Source", ["src/**"], "approves")],
			pr: { diff: diffOf("src/a.ts", "notes.txt") },
			title: "Passed with no approval from Open Ship",
			status: "completed",
			conclusion: "success",
		},
		{
			name: "passed and approved",
			rules: [rule("Routine", ["**"], "approves")],
			title: "Passed and approved by Open Ship",
			status: "completed",
			conclusion: "success",
			approves: true,
		},
		{
			name: "this change breaks a policy file",
			rules: [rule("Routine", ["**"], "approves")],
			pr: { diff: diffOf(POLICY) },
			prepare: (t, pr) => t.forge.setFile(REPO, pr.headSha, POLICY, "version: 2\n"),
			title: "This change breaks a policy file",
			status: "completed",
			conclusion: "failure",
		},
		{
			name: "default branch policy file cannot be used",
			policyText: (mode) => `version: 1\nmode: ${mode}\nrules: nope\n`,
			title: "The policy file on the default branch cannot be used",
			status: "completed",
			conclusion: "failure",
		},
	];

	for (const mode of ["enforce", "observe"] as const) {
		for (const [index, row] of rows.entries()) {
			it(`${mode} mode: ${row.name}`, async () => {
				const t = (instance = await startOn());
				t.forge.setPolicy(REPO, row.policyText ? row.policyText(mode) : { version: 1, mode, rules: row.rules });
				const pr = t.forge.addPullRequest({ repo: REPO, number: 100 + index, ...row.pr });
				row.prepare?.(t, pr);
				await t.sendPullRequest("opened", pr);
				if (row.after) {
					await t.approvalsCheck(pr);
					await row.after(t, pr);
				}

				if (mode === "enforce") {
					const check = await t.approvalsCheck(pr, row.title);
					expect(check.status).toBe(row.status);
					expect(check.conclusion).toBe(row.conclusion);
					expect(t.forge.approvals(REPO, pr.number).filter((a) => a.state === "approved")).toHaveLength(row.approves ? 1 : 0);
				} else {
					const check = await t.approvalsCheck(pr, `(observe mode) ${row.title}`);
					expect(check.status).toBe("completed");
					expect(check.conclusion).toBe("neutral");
					expect(t.forge.approvals(REPO, pr.number)).toEqual([]);
				}
			});
		}
	}
});

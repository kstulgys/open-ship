import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";
const POLICY = ".open-ship/approvals.yml";

type DiffEntry = string | { path: string; mode?: string; status?: "added" | "removed" | "modified" };

/** A unified diff in `git diff` format that changes each file by one line. */
function diffOf(...entries: DiffEntry[]): string {
	return entries
		.map((entry) => {
			const { path, mode = "100644", status = "modified" } = typeof entry === "string" ? { path: entry } : entry;
			const head = [`diff --git a/${path} b/${path}`];
			if (status === "added") head.push(`new file mode ${mode}`, "index 0000000..1111111", "--- /dev/null", `+++ b/${path}`, "@@ -0,0 +1 @@", "+new");
			else if (status === "removed") head.push(`deleted file mode ${mode}`, "index 1111111..0000000", `--- a/${path}`, "+++ /dev/null", "@@ -1 +0,0 @@", "-old");
			else head.push(`index 1111111..2222222 ${mode}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", "-old", "+new");
			return head.join("\n");
		})
		.join("\n")
		.concat("\n");
}

function rule(purpose: string, paths: string[], openShip: string, seats?: unknown): Record<string, unknown> {
	return { purpose, paths, verdict: { open_ship: openShip, ...(seats !== undefined && { seats }) } };
}

describe("Approvals", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: string | Record<string, unknown>): Promise<TestInstance> {
		const t = (instance = await TestInstance.start());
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
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("All", ["**"], "approves")] }, "feature-4");
		const pr = await open(t, 4);
		await t.settle();

		expect(t.forge.checks(REPO).filter((c) => c.name === "Open Ship Approvals")).toEqual([]);
	});

	it("reads the Policy from the default branch, not from the base branch of the pull request", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setDefaultBranch(REPO, "trunk");
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("All", ["**"], "blocks")] }, "trunk");
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("All", ["**"], "approves")] }, "release");
		const pr = await open(t, 5, { baseRef: "release" });

		await t.approvalsCheck(pr, "Held by a policy rule");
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

describe("Approvals Check titles", () => {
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
				const t = (instance = await TestInstance.start());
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

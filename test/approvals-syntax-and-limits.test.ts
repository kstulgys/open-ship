import { afterEach, describe, expect, it } from "vitest";
import { diffOf, rule } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";

describe("Approvals path syntax and People lists", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(rules: Record<string, unknown>[]): Promise<TestInstance> {
		const t = (instance = await TestInstance.start());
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

describe("The Policy file name", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const YAML = ".open-ship/approvals.yaml";

	it("is read as approvals.yaml when approvals.yml does not exist", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setFile(REPO, "main", YAML, "version: 1\nmode: enforce\nrules: [{ purpose: All, paths: ['**'], verdict: { open_ship: blocks } }]\n");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", pr);

		await t.approvalsCheck(pr, "Held by a policy rule");
	});

	it("is approvals.yml when both files exist", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("All", ["**"], "approves")] });
		t.forge.setFile(REPO, "main", YAML, "version: 1\nmode: enforce\nrules: [{ purpose: All, paths: ['**'], verdict: { open_ship: blocks } }]\n");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 2 });
		await t.sendPullRequest("opened", pr);

		await t.approvalsCheck(pr, "Passed and approved by Open Ship");
	});

	it("treats approvals.yaml as a protected file and checks a change to it", async () => {
		const t = (instance = await TestInstance.start());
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

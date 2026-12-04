import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffOf, rule } from "./harness/approvals.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const POLICY = ".open-ship/approvals.yml";

describe.each(RUNTIMES)("A pull request that changes the Policy (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function open(number: number, headPolicy: string, basePolicy?: Record<string, unknown>) {
		const t = (instance = await startOn());
		if (basePolicy) t.forge.setPolicy(REPO, basePolicy);
		const pr = t.forge.addPullRequest({ repo: REPO, number, diff: diffOf(POLICY) });
		t.forge.setFile(REPO, pr.headSha, POLICY, headPolicy);
		await t.sendPullRequest("opened", pr);
		return { t, pr };
	}

	it("gets a comment that lists each Policy error, unknown keys included", async () => {
		const { t } = await open(
			1,
			[
				"version: 2",
				"mode: strict",
				"owners: [alice]",
				"rules:",
				"  - purpose: Payments",
				"    paths: ['src/payments/**', '/abs']",
				"    color: red",
				"    verdict:",
				"      open_ship: merges",
				"      seats:",
				"        - count: 0",
				"          from: [humans, 'pr/everyone']",
				"  - paths: []",
				"    verdict: { seats: -1 }",
			].join("\n"),
		);
		await t.forge.waitFor((f) => f.comments(REPO, 1).length > 0);

		const [comment] = t.forge.comments(REPO, 1);
		expect(comment!.body).toContain(POLICY);
		for (const key of [
			"version",
			"mode",
			"owners",
			"rules[0].paths[1]",
			"rules[0].color",
			"rules[0].verdict.open_ship",
			"rules[0].verdict.seats[0].count",
			"rules[0].verdict.seats[0].from[1]",
			"rules[1].purpose",
			"rules[1].paths",
			"rules[1].verdict.open_ship",
			"rules[1].verdict.seats",
		]) {
			expect(comment!.body).toContain(`\`${key}\``);
		}
		expect(comment!.body).toMatch(/12 errors/);
	});

	it("gets no comment when the new Policy is valid, and edits the error comment in place once it is fixed", async () => {
		const valid = "version: 1\nmode: enforce\nrules:\n  - purpose: All\n    paths: ['**']\n    verdict: { open_ship: comments, seats: [{ count: 1, from: [humans, '!pr/authors'] }] }\n";
		const { t, pr } = await open(2, "version: 1\nrules: [{ purpose: All }]\n");
		await t.forge.waitFor((f) => f.comments(REPO, 2).length > 0);

		const fixed = t.forge.push(pr, { headSha: "fixed2".padEnd(40, "0") });
		t.forge.setFile(REPO, fixed.headSha, POLICY, valid);
		await t.sendPullRequest("synchronize", fixed);
		await t.forge.waitFor((f) => /is valid/.test(f.comments(REPO, 2)[0]!.body));
		expect(t.forge.comments(REPO, 2)).toHaveLength(1);

		const pr3 = t.forge.addPullRequest({ repo: REPO, number: 3, diff: diffOf(POLICY) });
		t.forge.setFile(REPO, pr3.headSha, POLICY, valid);
		t.forge.setPolicy(REPO, valid);
		await t.sendPullRequest("opened", pr3);
		await t.approvalsCheck(pr3);
		expect(t.forge.comments(REPO, 3)).toEqual([]);
	});

	it("is judged by the Policy on the default branch, not by its own", async () => {
		const { t, pr } = await open(
			4,
			"version: 1\nmode: enforce\nrules:\n  - purpose: Anything goes\n    paths: ['**']\n    verdict: { open_ship: approves }\n",
			{ version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] },
		);

		await t.approvalsCheck(pr, "Waiting on human review from any person (1/3)");
		expect(t.forge.approvals(REPO, 4)).toEqual([]);
	});

	it("fails the Check while its Policy has errors, even when the default branch Policy would pass it", async () => {
		const { t, pr } = await open(5, "version: 1\nrules: [{ purpose: x, paths: ['**'], verdict: { open_ship: maybe } }]\n", {
			version: 1,
			mode: "enforce",
			rules: [rule("Routine", ["**"], "approves")],
		});

		const check = await t.approvalsCheck(pr, "This change breaks a policy file");
		expect(check.conclusion).toBe("failure");
		expect(check.output?.summary).toContain("rules[0].verdict.open_ship");
	});
});

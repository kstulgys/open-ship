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
});

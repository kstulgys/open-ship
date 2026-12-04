// The Steward session as a Domain aggregate with one saga for each step: each session of a pull request is its own Run,
// and a restart in the middle of a step runs that step again.
import { afterEach, describe, expect, it } from "vitest";
import { DASHBOARD_ENV, signIn, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

function gitPullRequest(open: TestInstance, number: number): Promise<FakePullRequest> {
	return open.forge.addGitPullRequest({ repo: "acme/app", number }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
}

function commentsMatching(open: TestInstance, pr: FakePullRequest, pattern: RegExp): number {
	return open.forge.comments(pr.repo, pr.number).filter((c) => pattern.test(c.body)).length;
}

function scriptFix(open: TestInstance): void {
	open.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
	open.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
	open.steward.replyWithToolCall("finish_steward", { summary: "The total starts at 0 now." });
}

describe("The Steward sessions of a pull request", () => {
	it("are each a Run of their own: a session after a stop gets a new Run name, and the first one stays ended", async () => {
		instance = await TestInstance.start({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const pr = await gitPullRequest(open, 131);
		await open.sendComment(pr, "@open-ship steward");
		await open.forge.waitFor(() => commentsMatching(open, pr, /waits for/i) === 1);
		await open.sendComment(pr, "@open-ship stop");
		await open.forge.waitFor(() => commentsMatching(open, pr, /ended the session/) === 1);
		await open.sendComment(pr, "@open-ship steward");
		await open.forge.waitFor(() => commentsMatching(open, pr, /waits for/i) === 2);

		const { browser } = await signIn(open, "alice");
		const runs = (await browser.json("/")).runs as { name: string; workflow: string; status: string }[];
		const steward = runs.filter((r) => r.workflow === "openship.steward").map((r) => [r.name, r.status]);
		expect(steward.sort()).toEqual([
			["acme/app#131/steward", "completed"],
			["acme/app#131/steward/2", "waiting"],
		]);
		expect(open.steward.calls).toBe(0);
	});
});

describe("A Steward round that a restart cuts off", () => {
	it("runs again after the boot, and pushes its fix once", async () => {
		instance = await TestInstance.start();
		const open = instance;
		const pr = await gitPullRequest(open, 132);
		open.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		const round = open.steward.hang();
		await open.sendComment(pr, "@open-ship steward");
		await round.reached;

		await open.restart();
		scriptFix(open);
		await open.forge.waitFor((f) => f.pushes.length === 1 && open.steward.pending === 0);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(open.forge.pushes).toHaveLength(1);
		expect(await open.forge.commitsSince("acme/app", pr.headRef, pr.headSha)).toHaveLength(1);
	});
});

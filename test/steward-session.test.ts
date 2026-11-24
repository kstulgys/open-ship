import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { userText } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const DAY = 24 * 60 * 60 * 1000;

/** A pull request on a real git repository. No check fails on it yet. */
function gitPullRequest(instance: TestInstance, number: number, extra: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
	return instance.forge.addGitPullRequest(
		{ repo: "acme/app", number, ...extra },
		{ base: { "src/sum.ts": BASE_SUM, "README.md": "# app\n" }, head: { "src/sum.ts": BROKEN_SUM } },
	);
}

function failCheck(instance: TestInstance, pr: FakePullRequest): Promise<{ status: number }> {
	instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "FAIL test/sum.test.ts > sum of no values\nexpected 1 to be 0" });
	return instance.sendCheckRun(pr, { name: "test", conclusion: "failure" });
}

/** Script one fix round: edit the file, push, finish. */
function scriptFix(instance: TestInstance, message = "Start the sum at 0"): void {
	instance.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
	instance.steward.replyWithToolCall("push", { message });
	instance.steward.replyWithToolCall("finish_steward", { summary: "The total started at 1. It starts at 0 now." });
}

function commentsMatching(instance: TestInstance, pr: FakePullRequest, pattern: RegExp): number {
	return instance.forge.comments(pr.repo, pr.number).filter((c) => pattern.test(c.body)).length;
}

/** Wait until the session posted the comment that says it waits. */
async function waiting(instance: TestInstance, pr: FakePullRequest, count = 1): Promise<void> {
	await instance.forge.waitFor(() => commentsMatching(instance, pr, /waits for/i) >= count);
	await pause(200);
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("A Steward session waits across events", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("makes no model call while it waits, and a new failing check wakes it to push a fix", async () => {
		instance = await TestInstance.start();
		const pr = await gitPullRequest(instance, 101);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);
		await pause(300);
		expect(instance.steward.calls).toBe(0);

		scriptFix(instance);
		await failCheck(instance, pr);
		await instance.forge.waitFor((f) => f.pushes.length === 1 && instance!.steward.pending === 0);

		const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commits).toHaveLength(1);
		expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
		const calls = instance.steward.calls;
		await pause(300);
		expect(instance.steward.calls).toBe(calls);
	});
});

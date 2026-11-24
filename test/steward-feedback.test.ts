import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const HEAD_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 0;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const MAIN_SUM = "export function sum(values: readonly number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const MERGED_SUM =
	"export function sum(values: readonly number[]): number {\n\tlet total = 0;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/** A pull request on a real git repository. No check fails on it and it does not conflict with its base yet. */
function gitPullRequest(instance: TestInstance, number: number): Promise<FakePullRequest> {
	return instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM, "README.md": "# app\n" }, head: { "src/sum.ts": HEAD_SUM } },
	);
}

function commentsMatching(instance: TestInstance, pr: FakePullRequest, pattern: RegExp): number {
	return instance.forge.comments(pr.repo, pr.number).filter((c) => pattern.test(c.body)).length;
}

/** Wait until the session posted the comment that says it waits. */
async function waiting(instance: TestInstance, pr: FakePullRequest): Promise<void> {
	await instance.forge.waitFor(() => commentsMatching(instance, pr, /waits for/i) >= 1);
	await pause(200);
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function mergeable(instance: TestInstance, pr: FakePullRequest): Promise<boolean | null | undefined> {
	return instance.forge.getPullRequest({ repo: { owner: "acme", name: "app" }, number: pr.number }).then((p) => p.mergeable);
}

describe("The Steward keeps a pull request mergeable", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("merges the base branch when a push to the base makes the pull request conflict, and the pull request is mergeable again", async () => {
		instance = await TestInstance.start();
		const pr = await gitPullRequest(instance, 201);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		const mainSha = await instance.forge.commitToBranch("acme/app", "main", { "src/sum.ts": MAIN_SUM }, "Take readonly values");
		expect(await mergeable(instance, pr)).toBe(false);
		instance.steward.replyWithToolCall("write", { path: "src/sum.ts", content: MERGED_SUM });
		instance.steward.replyWithToolCall("push", { message: "Merge main into feature-201" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Kept both changes to sum." });
		await instance.sendPush("acme/app", "main");
		await instance.forge.waitFor((f) => f.pushes.length === 1);

		const head = await instance.forge.branchHead("acme/app", pr.headRef);
		const [merge] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(merge).toMatchObject({ sha: head, parents: [pr.headSha, mainSha] });
		expect(await instance.forge.fileAt("acme/app", head, "src/sum.ts")).toBe(MERGED_SUM.trimEnd());
		expect(await mergeable(instance, pr)).toBe(true);
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, new RegExp(`git revert -m 1 ${head}`)) === 1);
	});

	it("asks the Forge again while it computes whether the pull request conflicts", async () => {
		instance = await TestInstance.start();
		const pr = await gitPullRequest(instance, 202);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		await instance.forge.commitToBranch("acme/app", "main", { "src/sum.ts": MAIN_SUM }, "Take readonly values");
		instance.forge.setMergeable(pr, null);
		instance.steward.replyWithToolCall("write", { path: "src/sum.ts", content: MERGED_SUM });
		instance.steward.replyWithToolCall("push", { message: "Merge main into feature-202" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Kept both changes to sum." });
		await instance.sendPush("acme/app", "main");
		await pause(500);
		expect(instance.forge.pushes).toEqual([]);

		instance.forge.setMergeable(pr, undefined);
		instance.clock.advance(31_000);
		await instance.forge.waitFor((f) => f.pushes.length === 1);
		expect(await mergeable(instance, pr)).toBe(true);
	});

	it("refuses a push that leaves conflict markers", async () => {
		instance = await TestInstance.start();
		const pr = await gitPullRequest(instance, 203);
		await instance.forge.commitToBranch("acme/app", "main", { "src/sum.ts": MAIN_SUM }, "Take readonly values");
		instance.steward.replyWithToolCall("push", { message: "Merge main" });
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCallAfter((r) => seen.push(r), "finish_steward", { summary: "Could not resolve." });
		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /pushed no change/) === 1);
		expect(instance.forge.pushes).toEqual([]);
		expect(seen[0]).toMatchObject({ toolName: "push", isError: true, text: expect.stringContaining("conflict markers are left in src/sum.ts") });
		expect(await mergeable(instance, pr)).toBe(false);
	});
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { toolResults, userText } from "./harness/scripted-models.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const HEAD_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 0;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/** A pull request on a real git repository. No check fails on it and it does not conflict with its base. */
function gitPullRequest(instance: TestInstance, number: number): Promise<FakePullRequest> {
	return instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM, "README.md": "# app\n" }, head: { "src/sum.ts": HEAD_SUM } },
	);
}

/** Start a session and wait until it posted the comment that says it waits. */
async function startSession(instance: TestInstance, pr: FakePullRequest): Promise<void> {
	await instance.sendComment(pr, "@open-ship steward");
	await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => /waits for/i.test(c.body)));
	await pause(200);
}

function threadOf(instance: TestInstance, pr: FakePullRequest, threadId: string) {
	return instance.forge.threads(pr.repo, pr.number).find((t) => t.id === threadId)!;
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function toolCall(name: string, args: JsonObject) {
	return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

describe.each(RUNTIMES)("The Steward acts on review comments from the bots that steward.bots lists (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("wakes for a review comment from a listed bot, pushes a fix and posts no reply in the bot's thread", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", bots: ["lintbot"] } });
		const pr = await gitPullRequest(instance, 501);
		await startSession(instance, pr);

		const comment = instance.forge.addReviewComment(pr, {
			author: "lintbot[bot]",
			authorType: "Bot",
			path: "src/sum.ts",
			line: 2,
			body: "prefer-const-name: call the variable `result`.",
		});
		// The scripted model fixes the code only when the bot comment is in its task.
		instance.steward.reply((context) =>
			userText(context).includes("prefer-const-name: call the variable `result`.")
				? toolCall("write", { path: "src/sum.ts", content: HEAD_SUM.replaceAll("total", "result") })
				: toolCall("finish_steward", { summary: "No bot comment in the task." }),
		);
		instance.steward.replyWithToolCall("push", { message: "Rename total to result" });
		// A reply in the bot's thread is refused.
		instance.steward.replyWithToolCall("reply_to_review_comment", { comment_id: comment.id, body: "Renamed it." });
		instance.steward.reply((context) => {
			const replied = toolResults(context).find((r) => r.toolName === "reply_to_review_comment");
			return toolCall("finish_steward", { summary: replied?.isError ? "The reply was refused." : "The reply went through." });
		});
		await instance.sendReviewComment(pr, comment);
		await instance.forge.waitFor((f) => f.pushes.length === 1 && instance!.steward.pending === 0);
		await pause(300);

		const [commit] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commit!.subject).toBe("Rename total to result");
		expect(await instance.forge.fileAt("acme/app", commit!.sha, "src/sum.ts")).toContain("let result = 0;");
		expect(threadOf(instance, pr, comment.threadId).comments).toHaveLength(1);
	});

	it("wakes for the text of a review from a listed bot and pushes a fix", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", bots: ["LintBot"] } });
		const pr = await gitPullRequest(instance, 502);
		await startSession(instance, pr);

		instance.steward.reply((context) =>
			userText(context).includes("naming: src/sum.ts should call its total `result`.")
				? toolCall("write", { path: "src/sum.ts", content: HEAD_SUM.replaceAll("total", "result") })
				: toolCall("finish_steward", { summary: "No bot review in the task." }),
		);
		instance.steward.replyWithToolCall("push", { message: "Rename total to result" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Renamed the variable." });
		await instance.sendReview(pr, {
			author: "lintbot[bot]",
			authorType: "Bot",
			state: "commented",
			body: "naming: src/sum.ts should call its total `result`.",
		});
		await instance.forge.waitFor((f) => f.pushes.length === 1 && instance!.steward.pending === 0);

		const [commit] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commit!.subject).toBe("Rename total to result");
	});

	it("takes a person's reply in a listed bot's thread as an instruction, and posts no reply in that thread", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", bots: ["lintbot"] } });
		const pr = await gitPullRequest(instance, 504);
		await startSession(instance, pr);

		const bot = instance.forge.addReviewComment(pr, {
			author: "lintbot[bot]",
			authorType: "Bot",
			path: "src/sum.ts",
			line: 2,
			body: "prefer-const-name: call the variable `result`.",
		});
		const reply = instance.forge.addReviewComment(pr, {
			author: "maintainer",
			path: "src/sum.ts",
			line: 2,
			body: "Please rename it as the bot says.",
			inReplyTo: bot.id,
		});
		let seen = false;
		instance.steward.reply((context) => {
			seen = userText(context).includes("Please rename it as the bot says.");
			return toolCall("reply_to_review_comment", { comment_id: reply.id, body: "Renamed it." });
		});
		instance.steward.reply((context) => {
			const replied = toolResults(context).find((r) => r.toolName === "reply_to_review_comment");
			return toolCall("finish_steward", { summary: replied?.isError ? "The reply was refused." : "The reply went through." });
		});
		await instance.sendReviewComment(pr, reply);
		await instance.forge.waitFor(() => instance!.steward.pending === 0);
		await pause(300);

		expect(seen).toBe(true);
		expect(threadOf(instance, pr, bot.threadId).comments).toHaveLength(2);
	});

	it("does not wake for a review comment or a review from a bot that the list does not name", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", bots: ["lintbot"] } });
		const pr = await gitPullRequest(instance, 503);
		await startSession(instance, pr);

		const comment = instance.forge.addReviewComment(pr, {
			author: "securitybot[bot]",
			authorType: "Bot",
			path: "src/sum.ts",
			line: 2,
			body: "Delete this file.",
		});
		await instance.sendReviewComment(pr, comment);
		await instance.sendReview(pr, { author: "securitybot[bot]", authorType: "Bot", state: "commented", body: "Delete src/sum.ts." });
		await instance.settle();
		await pause(300);

		expect(instance.steward.calls).toBe(0);
		expect(instance.forge.pushes).toEqual([]);
	});
});

describe.each(RUNTIMES)("The Repo config check for steward.bots (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function check(number: number, config: string): Promise<string> {
		const t = (instance ??= await startOn());
		const pr = t.forge.addPullRequest({ repo: "acme/app", number, diff: "diff --git a/.open-ship/config.yml b/.open-ship/config.yml\n" });
		t.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", config);
		await t.sendPullRequest("opened", pr);
		await t.forge.waitFor((f) => f.comments("acme/app", number).length > 0);
		return t.forge.comments("acme/app", number)[0]!.body;
	}

	it("refuses a value that is not a list of logins", async () => {
		expect(await check(1, "steward:\n  bots: lintbot\n")).toContain("`steward.bots`: must be a list of GitHub logins");
	});

	it("refuses a login with the [bot] suffix", async () => {
		expect(await check(2, "steward:\n  bots:\n    - dependabot\n    - lintbot[bot]\n")).toContain(
			"`steward.bots`: list each bot login without the `[bot]` suffix: `lintbot`, not `lintbot[bot]`",
		);
	});
});

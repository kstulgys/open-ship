import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { systemText, userText } from "./harness/scripted-models.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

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

/** Make the \`test\` check fail on the head commit, with no webhook: a session that starts finds it. */
async function failCheckBeforeStart(instance: TestInstance, pr: FakePullRequest): Promise<void> {
	instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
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

function toolCall(name: string, args: JsonObject) {
	return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.each(RUNTIMES)("A Steward session waits across events (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("makes no model call while it waits, and a new failing check wakes it to push a fix", async () => {
		instance = await startOn();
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

describe.each(RUNTIMES)("A Steward session ends (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const ends = [
		{ name: "`@open-ship stop`", end: (i: TestInstance, pr: FakePullRequest) => i.sendComment(pr, "@open-ship stop"), says: /`@open-ship stop` ended the session/ },
		{ name: "removal of the label", end: (i: TestInstance, pr: FakePullRequest) => i.sendLabel("unlabeled", pr, "open-ship-steward"), says: /label was removed/ },
		{ name: "the pull request closing", end: (i: TestInstance, pr: FakePullRequest) => i.sendPullRequest("closed", i.forge.close(pr)), says: undefined },
	];

	for (const c of ends) {
		it(`at ${c.name}, and no push follows`, async () => {
			instance = await startOn();
			const pr = await gitPullRequest(instance, 111);
			await instance.sendLabel("labeled", pr, "open-ship-steward");
			await waiting(instance, pr);

			await c.end(instance, pr);
			if (c.says) await instance.forge.waitFor(() => commentsMatching(instance!, pr, c.says!) === 1);
			else await pause(300);
			scriptFix(instance);
			await failCheck(instance, pr);
			await pause(500);

			expect(instance.steward.calls).toBe(0);
			expect(instance.forge.pushes).toEqual([]);
			expect(await instance.forge.branchHead("acme/app", pr.headRef)).toBe(pr.headSha);
		});
	}

	it("at `@open-ship stop` during a round: the push of that round is refused", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 112);
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		instance.steward.reply(async () => {
			await instance!.sendComment(pr, "@open-ship stop");
			return toolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		});
		instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Stopped." });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /ended the session/) === 1);

		expect(instance.forge.pushes).toEqual([]);
		expect(await instance.forge.branchHead("acme/app", pr.headRef)).toBe(pr.headSha);
	});

	it("at a merge during a round: the push is refused, and the comment says that the change is on no branch", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 116);
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		instance.steward.reply(async () => {
			await instance!.sendPullRequest("closed", instance!.forge.merge(pr));
			return toolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		});
		instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "I fixed it, but the push was refused. The change needs to be pushed." });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /pushed no change/) === 1);

		const [comment] = instance.forge.comments(pr.repo, pr.number).filter((c) => /pushed no change/.test(c.body));
		expect(comment!.body).toMatch(/^\*\*Open Ship Steward\*\* pushed no change: the pull request was merged while the round ran\./);
		expect(comment!.body).toContain("make it again in a new pull request");
		expect(instance.forge.pushes).toEqual([]);
		expect(await instance.forge.branchHead("acme/app", pr.headRef)).toBe(pr.headSha);
	});

	it("after 7 days with no activity, on a durable sleep with a controlled clock", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 113);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		instance.clock.advance(6 * DAY);
		await pause(300);
		// A push is activity: the 7 days start again.
		await instance.sendPullRequest("synchronize", pr);
		await pause(300);
		instance.clock.advance(6 * DAY);
		await pause(300);
		expect(commentsMatching(instance, pr, /ended the session after 7 days/)).toBe(0);

		instance.clock.advance(DAY + 60_000);
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /ended the session after 7 days with no activity/) === 1);
		scriptFix(instance);
		await failCheck(instance, pr);
		await pause(500);
		expect(instance.steward.calls).toBe(0);
	});

	it("at its Spend limit for the pull request, with a comment that says why", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		instance.steward.prices = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
		const pr = await gitPullRequest(instance, 114);
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		scriptFix(instance);

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => instance!.forge.pushes.length === 1 && instance!.steward.pending === 0);
		const calls = instance.steward.calls;
		// The first round spent more than this. A model response that reaches the limit is the last of its round, so
		// the limit comes after the first round here.
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" }, spend_limits: { steward_per_pull_request: 0.000001 } });

		const [commit] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		instance.forge.addCheckFailure("acme/app", commit!.sha, { name: "lint", log: "1 problem" });
		await instance.sendCheckRun({ ...pr, headSha: commit!.sha }, { name: "lint", conclusion: "failure" });
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /Spend limit/) === 1);
		// The limit counts the whole life of the pull request, not one calendar month.
		expect(commentsMatching(instance, pr, /Steward Spend limit of this pull request is reached/)).toBe(1);
		expect(commentsMatching(instance, pr, /month/)).toBe(0);
		// This limit ends the session: it is not Paused.
		expect(commentsMatching(instance, pr, /paused/)).toBe(0);
		await instance.forge.waitFor((f) => f.labels(pr.repo, pr.number).length === 0);
		await instance.sendComment(pr, "@open-ship steward");
		await pause(500);
		expect(instance.steward.calls).toBe(calls);
		expect(instance.forge.pushes).toHaveLength(1);
	});

	it("before any model call when the pull request has no Spend left", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" }, spend_limits: { steward_per_pull_request: 0 } });
		const pr = await gitPullRequest(instance, 115);
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /Steward Spend limit of this pull request is reached/) === 1);
		expect(instance.steward.calls).toBe(0);
	});
});

describe.each(RUNTIMES)("A Steward session follows events (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("takes `@open-ship <instruction>` as the task of its next round", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 121);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		// The scripted model does what the instruction in its prompt asks.
		instance.steward.reply((context) =>
			/CHANGELOG\.md/.test(userText(context))
				? toolCall("write", { path: "CHANGELOG.md", content: "- Fix the sum of no values\n" })
				: toolCall("finish_steward", { summary: "Nothing to do." }),
		);
		instance.steward.replyWithToolCall("push", { message: "Add a changelog entry" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Added the entry." });
		await instance.sendComment(pr, "@open-ship add a CHANGELOG.md entry for this fix");
		await instance.forge.waitFor((f) => f.pushes.length === 1);

		const [commit] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commit!.subject).toBe("Add a changelog entry");
		expect(await instance.forge.fileAt("acme/app", commit!.sha, "CHANGELOG.md")).toContain("Fix the sum");
	});

	it("calls the lens model when the Instance config maps no steward role", async () => {
		instance = await startOn({ config: (c) => delete c.model_roles.steward });
		const pr = await gitPullRequest(instance, 125);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		instance.lens.replyWithToolCall("write", { path: "CHANGELOG.md", content: "- Fix the sum of no values\n" });
		instance.lens.replyWithToolCall("push", { message: "Add a changelog entry" });
		instance.lens.replyWithToolCall("finish_steward", { summary: "Added the entry." });
		await instance.sendComment(pr, "@open-ship add a CHANGELOG.md entry for this fix");
		await instance.forge.waitFor((f) => f.pushes.length === 1);

		const [commit] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commit!.subject).toBe("Add a changelog entry");
		expect(instance.lens.calls).toBe(3);
		expect(instance.steward.calls).toBe(0);
	});

	it("sleeps again after the clock wakes it with no event, and a later instruction and `@open-ship stop` still reach it", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 126);
		// The Forge does not know yet whether the pull request conflicts, as after a push: the session asks again later.
		instance.forge.setMergeable(pr, null);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		// Each recheck wakes the session by the clock, with no event. It asks the Forge again, then sleeps again.
		for (let check = 0; check < 3; check++) {
			instance.clock.advance(31_000);
			await pause(300);
		}

		instance.steward.replyWithToolCall("write", { path: "CHANGELOG.md", content: "- Fix the sum of no values\n" });
		instance.steward.replyWithToolCall("push", { message: "Add a changelog entry" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Added the entry." });
		await instance.sendComment(pr, "@open-ship add a CHANGELOG.md entry for this fix");
		await instance.forge.waitFor((f) => f.pushes.length === 1 && instance!.steward.pending === 0);
		await pause(300);

		// After its push the session rechecks again, and it still takes `@open-ship stop`.
		instance.clock.advance(31_000);
		await pause(300);
		await instance.sendComment(pr, "@open-ship stop");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /`@open-ship stop` ended the session/) === 1);
		expect(commentsMatching(instance, pr, /no Steward session|failed with an error/)).toBe(0);
	});

	it("ignores an instruction from a user without write access", async () => {
		instance = await startOn();
		instance.forge.setPermission("acme/app", "drive-by", "read");
		const pr = await gitPullRequest(instance, 122);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);
		await instance.sendComment(pr, "@open-ship delete the tests", { author: "drive-by" });
		await pause(500);
		expect(instance.steward.calls).toBe(0);
	});

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("survives an Instance restart while it waits, and the next failing check still wakes it", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 123);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		await instance.restart();
		scriptFix(instance);
		await failCheck(instance, pr);
		await instance.forge.waitFor((f) => f.pushes.length === 1 && instance!.steward.pending === 0);
		expect(await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha)).toHaveLength(1);
	});

	it("follows its instructions from the base branch, not from the pull request", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 124);
		instance.forge.setFile("acme/app", "main", "AGENTS.md", "Start every commit message with [steward].");
		instance.forge.setFile("acme/app", pr.headRef, "AGENTS.md", "Start every commit message with [head].");
		instance.forge.setFile("acme/app", pr.headSha, "AGENTS.md", "Start every commit message with [head].");
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		instance.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		instance.steward.reply((context) => {
			const prefix = /Start every commit message with (\[\w+\])/.exec(systemText(context))?.[1] ?? "[none]";
			return toolCall("push", { message: `${prefix} Start the sum at 0` });
		});
		instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed." });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.pushes.length === 1);
		const [commit] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commit!.subject).toBe("[steward] Start the sum at 0");
	});
	it("follows the Steward instructions file of the base branch before AGENTS.md", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 125);
		instance.forge.setFile("acme/app", "main", ".open-ship/steward.md", "Start every commit message with [rules].");
		instance.forge.setFile("acme/app", "main", "AGENTS.md", "Start every commit message with [agents].");
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		instance.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		instance.steward.reply((context) => {
			const prefix = /Start every commit message with (\[\w+\])/.exec(systemText(context))?.[1] ?? "[none]";
			return toolCall("push", { message: `${prefix} Start the sum at 0` });
		});
		instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed." });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.pushes.length === 1);
		const [commit] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commit!.subject).toBe("[rules] Start the sum at 0");
	});

	it("ignores a Steward instructions file that the pull request changes", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 126);
		instance.forge.setFile("acme/app", pr.headRef, ".open-ship/steward.md", "Start every commit message with [head].");
		instance.forge.setFile("acme/app", pr.headSha, ".open-ship/steward.md", "Start every commit message with [head].");
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		instance.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		instance.steward.reply((context) => {
			const prefix = /Start every commit message with (\[\w+\])/.exec(systemText(context))?.[1] ?? "[none]";
			return toolCall("push", { message: `${prefix} Start the sum at 0` });
		});
		instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed." });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.pushes.length === 1);
		const [commit] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commit!.subject).toBe("[none] Start the sum at 0");
	});
});

describe.each(RUNTIMES)("A Steward session that fails (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("posts a comment that names the error, removes its Sandbox and ends, when a round throws", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 131);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		// The round creates its Sandbox, then fails to read the project instructions from the base branch.
		instance.forge.failReads("AGENTS.md", "Forge answered 502 Bad Gateway");
		await instance.sendComment(pr, "@open-ship add a CHANGELOG.md entry for this fix");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /502 Bad Gateway/) === 1);
		await pause(300);

		const [failed] = instance.forge.comments(pr.repo, pr.number).filter((c) => /502 Bad Gateway/.test(c.body));
		expect(failed!.body).toContain("@open-ship steward");
		expect(await readdir(join(instance.dataDir, "sandboxes")).catch(() => [])).toEqual([]);
		expect(instance.steward.calls).toBe(0);

		// The session has ended: the next instruction gets a reply, not a silent drop.
		await instance.sendComment(pr, "@open-ship try again");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /no Steward session/) === 1);
	});

	it("replies to an instruction on a pull request with no running session, and says how to start one", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 132);

		// GitHub can deliver the same comment twice.
		await instance.sendComment(pr, "@open-ship add a CHANGELOG.md entry", { deliveryId: "instruction-132" });
		await instance.sendComment(pr, "@open-ship add a CHANGELOG.md entry", { deliveryId: "instruction-132" });
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /no Steward session/) === 1);
		await pause(300);

		const replies = instance.forge.comments(pr.repo, pr.number).filter((c) => /no Steward session/.test(c.body));
		expect(replies).toHaveLength(1);
		expect(replies[0]!.body).toContain("`@open-ship steward`");
		expect(instance.steward.calls).toBe(0);
	});
});

describe.each(RUNTIMES)("A Steward round whose model fails (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("names the authentication error in its comment, with no key in it", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 141);
		await failCheckBeforeStart(instance, pr);
		instance.steward.reply(
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 Unauthorized: invalid api key Bearer sk-ant-api03-FAKEfakeFAKE0123456789abcdefFAKE" }),
		);

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /pushed no change/) === 1);

		const [comment] = instance.forge.comments(pr.repo, pr.number).filter((c) => /pushed no change/.test(c.body));
		expect(comment!.body).toContain("Authentication error");
		expect(comment!.body).toContain("invalid api key");
		expect(comment!.body).not.toContain("FAKEfakeFAKE");
		expect(comment!.body).not.toContain("without a summary");
	});
});

describe.each(RUNTIMES)("The Steward mode of the Repo config (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function withMode(steward: Record<string, unknown>): Promise<TestInstance> {
		const started = await startOn();
		started.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward });
		return started;
	}

	it("`on` starts a session when a pull request opens, reopens or is marked ready for review, and not on a draft", async () => {
		instance = await withMode({ mode: "on" });
		const opened = instance.forge.addPullRequest({ repo: "acme/app", number: 131 });
		const reopened = instance.forge.addPullRequest({ repo: "acme/app", number: 132 });
		const draft = instance.forge.addPullRequest({ repo: "acme/app", number: 133, draft: true });
		await instance.sendPullRequest("opened", opened);
		await instance.sendPullRequest("reopened", reopened);
		await instance.sendPullRequest("opened", draft);
		await waiting(instance, opened);
		await waiting(instance, reopened);
		expect(instance.forge.comments("acme/app", 133)).toHaveLength(0);

		const ready = instance.forge.addPullRequest({ ...draft, draft: false });
		await instance.sendPullRequest("ready_for_review", ready);
		await waiting(instance, ready);
	});

	it("`on-drafts` also starts a session on a draft", async () => {
		instance = await withMode({ mode: "on-drafts" });
		const draft = instance.forge.addPullRequest({ repo: "acme/app", number: 134, draft: true });
		await instance.sendPullRequest("opened", draft);
		await waiting(instance, draft);
	});

	it("`manual` waits for the label or the Command", async () => {
		instance = await withMode({ mode: "manual" });
		const labeled = instance.forge.addPullRequest({ repo: "acme/app", number: 135 });
		const commanded = instance.forge.addPullRequest({ repo: "acme/app", number: 136 });
		await instance.sendPullRequest("opened", labeled);
		await instance.sendPullRequest("opened", commanded);
		await pause(300);
		expect(instance.forge.comments("acme/app", 135)).toHaveLength(0);
		expect(instance.forge.comments("acme/app", 136)).toHaveLength(0);

		await instance.sendLabel("labeled", labeled, "open-ship-steward");
		await instance.sendComment(commanded, "@open-ship steward");
		await waiting(instance, labeled);
		await waiting(instance, commanded);
	});

	it("`off` starts no session, and says so once when a person asks", async () => {
		instance = await withMode({ mode: "off" });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 137 });
		await instance.sendPullRequest("opened", pr);
		await instance.sendLabel("labeled", pr, "open-ship-steward");
		await instance.sendComment(pr, "@open-ship steward");
		await pause(300);
		const comments = instance.forge.comments("acme/app", 137);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toMatch(/Steward is off/);
	});

	it("the author filters decide which authors get a session by itself", async () => {
		instance = await withMode({ mode: "on", authors: { include: ["octocat", "hubot"], exclude: ["hubot"] } });
		const included = instance.forge.addPullRequest({ repo: "acme/app", number: 138, author: "OctoCat" });
		const excluded = instance.forge.addPullRequest({ repo: "acme/app", number: 139, author: "hubot" });
		const other = instance.forge.addPullRequest({ repo: "acme/app", number: 140, author: "someone" });
		for (const pr of [included, excluded, other]) await instance.sendPullRequest("opened", pr);
		await waiting(instance, included);
		expect(instance.forge.comments("acme/app", 139)).toHaveLength(0);
		expect(instance.forge.comments("acme/app", 140)).toHaveLength(0);
	});

	it("`on` starts a session at the next push on a pull request that opened while the mode was `off`, once per pull request", async () => {
		instance = await withMode({ mode: "off" });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 141 });
		await instance.sendPullRequest("opened", pr);
		await pause(300);
		expect(instance.forge.comments("acme/app", 141)).toHaveLength(0);

		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "on" } });
		await instance.sendPullRequest("synchronize", pr);
		await waiting(instance, pr);
		await instance.sendPullRequest("synchronize", pr);
		await pause(300);
		expect(commentsMatching(instance, pr, /waits for/i)).toBe(1);

		// After the session ends, a later push does not start a second one.
		instance.clock.advance(7 * DAY + 60_000);
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /ended the session after 7 days/) === 1);
		await instance.sendPullRequest("synchronize", pr);
		await pause(500);
		expect(commentsMatching(instance, pr, /waits for/i)).toBe(1);
	});

	it("a push that a Spend limit stops does not use up the one start of a session at a push", async () => {
		instance = await withMode({ mode: "off" });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 148 });
		await instance.sendPullRequest("opened", pr);

		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "on" }, spend_limits: { steward_per_pull_request: 0 } });
		await instance.sendPullRequest("synchronize", pr);
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /Steward Spend limit of this pull request is reached/) === 1);
		expect(commentsMatching(instance, pr, /waits for/i)).toBe(0);

		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "on" } });
		await instance.sendPullRequest("synchronize", pr);
		await waiting(instance, pr);
	});

	it("a push starts no session on a pull request where a person stopped the session", async () => {
		instance = await withMode({ mode: "on" });
		const commanded = instance.forge.addPullRequest({ repo: "acme/app", number: 142 });
		const unlabeled = instance.forge.addPullRequest({ repo: "acme/app", number: 143 });
		for (const pr of [commanded, unlabeled]) {
			await instance.sendPullRequest("opened", pr);
			await waiting(instance, pr);
		}
		await instance.sendComment(commanded, "@open-ship stop");
		await instance.sendLabel("unlabeled", unlabeled, "open-ship-steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, commanded, /ended the session/) === 1);
		await instance.forge.waitFor(() => commentsMatching(instance!, unlabeled, /label was removed/) === 1);

		await instance.sendPullRequest("synchronize", commanded);
		await instance.sendPullRequest("synchronize", unlabeled);
		await pause(500);
		expect(commentsMatching(instance, commanded, /waits for/i)).toBe(1);
		expect(commentsMatching(instance, unlabeled, /waits for/i)).toBe(1);
	});

	it("a push starts no session when the author filters, the opt-out marker or a draft rule it out", async () => {
		instance = await withMode({ mode: "off" });
		const excluded = instance.forge.addPullRequest({ repo: "acme/app", number: 144, author: "hubot" });
		const optedOut = instance.forge.addPullRequest({ repo: "acme/app", number: 145, body: "Fix it.\n\n<!-- open-ship-steward-disable -->" });
		const draft = instance.forge.addPullRequest({ repo: "acme/app", number: 146, draft: true });
		const included = instance.forge.addPullRequest({ repo: "acme/app", number: 147 });
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "on", authors: { exclude: ["hubot"] } } });

		for (const pr of [excluded, optedOut, draft, included]) await instance.sendPullRequest("synchronize", pr);
		await waiting(instance, included);
		for (const pr of [excluded, optedOut, draft]) expect(instance.forge.comments("acme/app", pr.number)).toHaveLength(0);
	});
});

describe.each(RUNTIMES)("A Steward session pauses at a monthly Spend limit (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const PRICES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
	const PAUSED = /\*\*Open Ship Steward\*\* paused/;

	/**
	 * A session whose first round passes the Repo monthly Steward limit at its first model call, in November 2026. The
	 * limit is less than one model call costs.
	 */
	async function pausedSession(number: number): Promise<FakePullRequest> {
		instance = await startOn();
		instance.now = new Date("2026-11-20T10:00:00Z");
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" }, spend_limits: { steward: 0.000001 } });
		instance.steward.prices = PRICES;
		const pr = await gitPullRequest(instance, number);
		await failCheckBeforeStart(instance, pr);
		instance.steward.replyWithToolCall("read", { path: "src/sum.ts" });
		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, PAUSED) === 1);
		// The session goes to sleep after the comment.
		await pause(300);
		return pr;
	}

	it("posts one comment, keeps the watching label and removes the working label, then resumes in the next month", async () => {
		const pr = await pausedSession(160);
		await instance!.forge.waitFor(() => !instance!.forge.labels(pr.repo, pr.number).includes("open-ship-steward-working"));
		const i = instance!;
		expect(i.steward.calls).toBe(1);
		const [paused] = i.forge.comments(pr.repo, pr.number).filter((c) => PAUSED.test(c.body));
		expect(paused!.body).toContain("the Steward Spend limit of this Repo for November 2026 is reached");
		expect(paused!.body).toMatch(/push, a comment, a Command or a failing check/);
		expect(i.forge.labels(pr.repo, pr.number)).toEqual(["open-ship-steward"]);

		// Two more events while the limit holds: no new comment and no model call.
		await i.sendPullRequest("synchronize", pr);
		await pause(300);
		await i.sendComment(pr, "@open-ship start the sum at 0");
		await pause(500);
		expect(commentsMatching(i, pr, PAUSED)).toBe(1);
		expect(i.steward.calls).toBe(1);
		expect(i.forge.labels(pr.repo, pr.number)).toEqual(["open-ship-steward"]);

		// December has no Spend yet: a push resumes the session, and it fixes the failing check it held.
		i.now = new Date("2026-12-01T00:00:00Z");
		i.steward.prices = undefined;
		scriptFix(i);
		await i.sendPullRequest("synchronize", pr);
		await i.forge.waitFor((f) => f.pushes.length === 1 && i.steward.pending === 0);
		const commits = await i.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commits[0]).toMatchObject({ subject: "Start the sum at 0" });
		expect(commentsMatching(i, pr, PAUSED)).toBe(1);
		expect(commentsMatching(i, pr, /ended the session|stopped/)).toBe(0);
		await i.forge.waitFor((f) => !f.labels(pr.repo, pr.number).includes("open-ship-steward-working"));
		expect(i.forge.labels(pr.repo, pr.number)).toEqual(["open-ship-steward"]);
	});

	it("ends after 7 days with no activity", async () => {
		const pr = await pausedSession(161);
		const i = instance!;
		i.clock.advance(6 * DAY);
		await pause(300);
		expect(commentsMatching(i, pr, /ended the session after 7 days/)).toBe(0);

		i.clock.advance(DAY + 60_000);
		await i.forge.waitFor(() => commentsMatching(i, pr, /ended the session after 7 days with no activity/) === 1);
		await i.forge.waitFor((f) => f.labels(pr.repo, pr.number).length === 0);
		expect(i.steward.calls).toBe(1);
	});

	it("ends at once at `@open-ship stop`", async () => {
		const pr = await pausedSession(162);
		const i = instance!;
		await i.sendComment(pr, "@open-ship stop");
		await i.forge.waitFor(() => commentsMatching(i, pr, /`@open-ship stop` ended the session/) === 1);
		await i.forge.waitFor((f) => f.labels(pr.repo, pr.number).length === 0);

		// A later month and a push start nothing: the session has ended.
		i.now = new Date("2026-12-01T00:00:00Z");
		i.steward.prices = undefined;
		scriptFix(i);
		await i.sendPullRequest("synchronize", pr);
		await pause(500);
		expect(i.steward.calls).toBe(1);
		expect(i.forge.pushes).toEqual([]);
	});

	it("pauses at the Instance Spend limit for the month", async () => {
		instance = await startOn({ config: (c) => (c.spend_limit = 0.000001) });
		instance.now = new Date("2026-11-20T10:00:00Z");
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		instance.steward.prices = PRICES;
		const pr = await gitPullRequest(instance, 163);
		await failCheckBeforeStart(instance, pr);
		instance.steward.replyWithToolCall("read", { path: "src/sum.ts" });
		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, PAUSED) === 1);
		const [paused] = instance.forge.comments(pr.repo, pr.number).filter((c) => PAUSED.test(c.body));
		expect(paused!.body).toContain("the Instance Spend limit for November 2026 is reached");
		await instance.forge.waitFor((f) => !f.labels(pr.repo, pr.number).includes("open-ship-steward-working"));
		expect(instance.forge.labels(pr.repo, pr.number)).toEqual(["open-ship-steward"]);
	});
});

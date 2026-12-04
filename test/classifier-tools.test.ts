import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ToolResultSeen, toolResults, userText } from "./harness/scripted-models.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const FILE = "src/big.ts";

/** A Classifier that explains its answer on the pull request with Findings and a comment. */
const REVIEW_BOT = {
	version: 1,
	description: "Is this change ready to ship?",
	model: "classifier",
	prompt: "Judge the change. Post a Finding for each problem you see.",
	outputs: { ready: { type: "criteria", values: ["yes", "no"] } },
	tools: ["findings", "comment"],
};

/** Two people approve a change, or one person when the condition is true. */
function relaxOn(condition: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		mode: "enforce",
		...extra,
		rules: [
			{
				purpose: "Code changes",
				paths: ["**"],
				verdict: { open_ship: "comments", seats: 2 },
				override: [{ if: condition, verdict: { seats: 1 } }],
			},
		],
	};
}

/** A diff that adds a file of `lines` lines, so that a Finding can point at each line. */
function addedFile(lines: number): string {
	const body = Array.from({ length: lines }, (_, i) => `+line ${i + 1}`);
	return [`diff --git a/${FILE} b/${FILE}`, "new file mode 100644", "index 0000000..1111111", "--- /dev/null", `+++ b/${FILE}`, `@@ -0,0 +1,${lines} @@`, ...body, ""].join("\n");
}

/** One model reply that calls these tools in order. */
function toolCalls(...calls: [string, JsonObject][]) {
	return fauxAssistantMessage(
		calls.map(([name, args]) => fauxToolCall(name, args)),
		{ stopReason: "toolUse" },
	);
}

function finding(line: number, severity: string, body: string): [string, JsonObject] {
	return ["post_finding", { path: FILE, line, severity, body }];
}

const ANSWER = { answers: [{ output: "ready", value: "yes" }] };

/** The Finding ID that a thread's first comment shows. */
function idOf(body: string | undefined): string {
	const id = /`(f-[0-9a-f]{8})`/.exec(body ?? "")?.[1];
	if (!id) throw new Error(`no Finding ID in ${body}`);
	return id;
}

describe.each(RUNTIMES)("Classifier tools findings and comment (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: Record<string, unknown>, definition: Record<string, unknown> = REVIEW_BOT) {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, policy);
		t.forge.setClassifier(REPO, "review_bot", definition);
		return t;
	}

	async function open(t: TestInstance, number: number, extra: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, diff: addedFile(20), ...extra });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	/** The comments that a Classifier posted with its comment tool. */
	function classifierComments(t: TestInstance, number: number) {
		return t.forge.comments(REPO, number).filter((c) => c.body.includes("open-ship-classifier-comment"));
	}

	it("posts two Findings as review threads, and repo/<name>.severity reads important when one is Important", async () => {
		const t = await start(relaxOn("repo/review_bot.severity = important"));
		t.classifier.reply(toolCalls(finding(3, "important", "Divides by zero when the list is empty."), finding(7, "nit", "The name hides what it counts.")));
		t.classifier.replyWithToolCall("submit_classification", { answers: [{ output: "ready", value: "no" }] });
		const pr = await open(t, 1);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		const threads = t.forge.threads(REPO, 1);
		expect(threads.map((th) => [th.path, th.line, th.resolved])).toEqual([
			[FILE, 3, false],
			[FILE, 7, false],
		]);
		expect(threads[0]!.comments[0]!.body).toMatch(/^🔴 \*\*Important\*\* `f-[0-9a-f]{8}`/u);
		expect(threads[0]!.comments[0]!.body).toContain("Divides by zero when the list is empty.");
		expect(threads[1]!.comments[0]!.body).toMatch(/^🟡 \*\*Nit\*\* `f-[0-9a-f]{8}`/u);
		expect(check.output?.summary).toContain("open Findings: 1 Important, 1 Nit");
	});

	it("keeps the Findings of each call apart: a call with other inputs reads only its own Findings", async () => {
		const withArea = { ...REVIEW_BOT, inputs: { area: { values: ["web", "api"], default: "web" } } };
		const t = await start(
			{
				version: 1,
				mode: "enforce",
				rules: [
					{
						purpose: "Web",
						paths: ["**"],
						verdict: { open_ship: "comments", seats: 1 },
						override: [{ if: "repo/review_bot(area=web).severity = important", verdict: { seats: 1 } }],
					},
					{
						purpose: "API",
						paths: ["**"],
						verdict: { open_ship: "comments", seats: 2 },
						override: [{ if: "repo/review_bot(area=api).severity < important", verdict: { seats: 1 } }],
					},
				],
			},
			withArea,
		);
		// Only the run for the web area posts a Finding.
		t.classifier.fallback((context) => {
			if (toolResults(context).length > 0 || !userText(context).includes("- area: web")) return toolCalls(["submit_classification", ANSWER]);
			return toolCalls(finding(3, "important", "Divides by zero when the list is empty."));
		});
		const pr = await open(t, 1);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(t.forge.threads(REPO, 1)).toHaveLength(1);
		expect(check.output?.summary).toContain("`repo/review_bot(area=web)`: ready = yes · open Findings: 1 Important");
		expect(check.output?.summary).toContain("`repo/review_bot(area=api)`: ready = yes · no open Findings");
	});

	it("refuses a seventeenth open Finding", async () => {
		const t = await start(relaxOn("repo/review_bot.severity < important"));
		const sixteen = Array.from({ length: 16 }, (_, i) => finding(i + 1, "nit", `Nit number ${i + 1}.`));
		t.classifier.reply(toolCalls(...sixteen, finding(17, "nit", "One nit too many.")));
		let seen: ToolResultSeen | undefined;
		t.classifier.replyWithToolCallAfter((r) => (seen = r), "submit_classification", ANSWER);
		const pr = await open(t, 2);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(seen).toMatchObject({ toolName: "post_finding", isError: true });
		expect(seen!.text).toContain("16 open Findings");
		expect(t.forge.threads(REPO, 2)).toHaveLength(16);
		expect(check.output?.summary).toContain("open Findings: 16 Nit");
	});

	it("resolves one of its own Findings in a later run, and opens it again in the run after", async () => {
		const t = await start(relaxOn("repo/review_bot.severity < important"));
		t.classifier.reply(toolCalls(finding(3, "important", "Divides by zero when the list is empty."), finding(7, "nit", "The name hides what it counts.")));
		t.classifier.replyWithToolCall("submit_classification", ANSWER);
		const pr = await open(t, 3);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		const id = idOf(t.forge.threads(REPO, 3)[0]!.comments[0]!.body);

		let prompt = "";
		t.classifier.reply((context) => {
			prompt = userText(context);
			return toolCalls(["resolve_finding", { id }]);
		});
		t.classifier.replyWithToolCall("submit_classification", ANSWER);
		await t.sendComment(pr, "@open-ship approvals rerun");

		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(prompt).toContain(`${id} (open, Important) ${FILE}:3`);
		expect(t.forge.threads(REPO, 3).map((th) => th.resolved)).toEqual([true, false]);

		t.classifier.reply(toolCalls(["reopen_finding", { id }]));
		t.classifier.replyWithToolCall("submit_classification", ANSWER);
		await t.sendComment(pr, "@open-ship approvals rerun");

		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(t.forge.threads(REPO, 3).map((th) => th.resolved)).toEqual([false, false]);
	});

	it("posts one comment and edits it on the next run, and refuses a text past 5,000 characters", async () => {
		const t = await start(relaxOn("repo/review_bot = yes"));
		t.classifier.reply(toolCalls(["post_comment", { text: "Ready: the change only adds a file." }]));
		t.classifier.replyWithToolCall("submit_classification", ANSWER);
		const pr = await open(t, 4);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(classifierComments(t, 4)).toHaveLength(1);
		expect(classifierComments(t, 4)[0]!.body).toContain("Ready: the change only adds a file.");

		t.classifier.reply(toolCalls(["post_comment", { text: "x".repeat(5001) }]));
		let seen: ToolResultSeen | undefined;
		t.classifier.replyWithToolCallAfter((r) => (seen = r), "post_comment", { text: "Still ready after a second look." });
		t.classifier.replyWithToolCall("submit_classification", ANSWER);
		await t.sendComment(pr, "@open-ship approvals rerun");

		await t.forge.waitFor((f) => f.comments(REPO, 4).some((c) => c.body.includes("Still ready after a second look.")));
		expect(seen).toMatchObject({ toolName: "post_comment", isError: true });
		expect(seen!.text).toContain("5,000");
		const comments = classifierComments(t, 4);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).not.toContain("Ready: the change only adds a file.");
	});

	it("posts no comment and no thread on a fork pull request or for an author without write access", async () => {
		const t = await start(relaxOn("repo/review_bot = yes"));
		const explain = () => toolCalls(finding(3, "important", "Divides by zero when the list is empty."), ["post_comment", { text: "Not ready." }]);
		const fork = await open(t, 5, { fork: true, headSha: "f00d".padEnd(40, "5") });
		await t.approvalsCheck(fork, "Waiting on a maintainer to vouch for this commit");
		t.classifier.reply(explain());
		t.classifier.replyWithToolCall("submit_classification", ANSWER);
		await t.sendComment(fork, `@open-ship approvals rerun ${fork.headSha}`);
		await t.approvalsCheck(fork, "Passed with no approval from Open Ship");

		t.forge.setPermission(REPO, "visitor", "read");
		t.classifier.reply(explain());
		t.classifier.replyWithToolCall("submit_classification", ANSWER);
		const outside = await open(t, 6, { author: "visitor" });
		await t.approvalsCheck(outside, "Waiting on human review from any person (0/1)");

		for (const number of [5, 6]) {
			expect(t.forge.threads(REPO, number)).toEqual([]);
			expect(classifierComments(t, number)).toEqual([]);
		}
		expect(t.classifier.calls).toBe(4);
	});

	it("keeps only the findings tool in Observe mode", async () => {
		const t = await start(relaxOn("repo/review_bot.severity < important", { mode: "observe" }));
		t.classifier.reply(toolCalls(finding(3, "nit", "The name hides what it counts."), ["post_comment", { text: "Ready." }]));
		t.classifier.replyWithToolCall("submit_classification", ANSWER);
		const pr = await open(t, 7);

		await t.approvalsCheck(pr, "(observe mode) Passed with no approval from Open Ship");
		expect(t.forge.threads(REPO, 7)).toHaveLength(1);
		expect(classifierComments(t, 7)).toEqual([]);
	});

	it("lets a person whom findings.resolution names resolve a Finding of the Classifier", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 2 },
					override: [{ if: "repo/review_bot.severity < important", verdict: { seats: 1 } }],
					findings: { resolution: { "repo/review_bot": ["maintainer"] } },
				},
			],
		});
		t.classifier.reply(toolCalls(finding(3, "important", "Divides by zero when the list is empty.")));
		t.classifier.replyWithToolCall("submit_classification", ANSWER);
		const pr = await open(t, 9);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		const id = idOf(t.forge.threads(REPO, 9)[0]!.comments[0]!.body);

		await t.sendComment(pr, `@open-ship approvals resolve ${id}`);

		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(t.forge.threads(REPO, 9)[0]!.resolved).toBe(true);
		expect(t.classifier.calls).toBe(2);
	});

	it("cannot use a Policy that reads the Findings of a Classifier with no findings tool, or names a missing Classifier in findings.resolution", async () => {
		const t = await start(
			{
				version: 1,
				mode: "enforce",
				rules: [
					{
						purpose: "Code changes",
						paths: ["**"],
						verdict: { open_ship: "comments", seats: 2 },
						override: [{ if: "repo/review_bot.severity < important", verdict: { seats: 1 } }],
						findings: { resolution: { "repo/typo_check": ["humans"] } },
					},
				],
			},
			{ ...REVIEW_BOT, tools: ["comment"] },
		);
		const pr = await open(t, 8);

		const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
		expect(check.output?.summary).toContain("repo/review_bot.severity reads the Findings of repo/review_bot");
		expect(check.output?.summary).toContain("`rules[0].findings.resolution.repo/typo_check`: names repo/typo_check");
		expect(check.output?.summary).toContain(".open-ship/classifiers/typo_check/def.yml");
		expect(t.classifier.calls).toBe(0);
	});
});

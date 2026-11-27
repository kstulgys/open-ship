import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ToolResultSeen, userText } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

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

describe("Classifier tools findings and comment", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: Record<string, unknown>, definition: Record<string, unknown> = REVIEW_BOT) {
		const t = (instance = await TestInstance.start());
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
});

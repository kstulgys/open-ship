import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { userText } from "./harness/scripted-models.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

function gitPullRequest(t: TestInstance, number: number): Promise<FakePullRequest> {
	return t.forge.addGitPullRequest(
		{ repo: REPO, number },
		{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
	);
}

function toolCall(name: string, args: Record<string, unknown>) {
	return fauxAssistantMessage([fauxToolCall(name, args as never)], { stopReason: "toolUse" });
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.each(RUNTIMES)("The Steward and the Approvals Check (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** A running Steward session that waits, on a pull request with no failing check. */
	async function waitingSession(number: number): Promise<{ t: TestInstance; pr: FakePullRequest }> {
		const t = (instance = await startOn());
		// Automatic Reviews are on, so a Policy that reads `open-ship/code_review` can start the Review it needs.
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" }, steward: { mode: "manual" } });
		const pr = await gitPullRequest(t, number);
		await t.sendComment(pr, "@open-ship steward");
		await t.forge.waitFor((f) => f.comments(REPO, number).some((c) => /waits for/.test(c.body)));
		await pause(200);
		return { t, pr };
	}

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("wakes a running Steward session when the Check waits on an open Important Finding", async () => {
		const { t, pr } = await waitingSession(1);
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 2 },
					override: [{ if: "open-ship/code_review = pass", verdict: { seats: 1 } }],
				},
			],
		});
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so an empty list sums to 1." }]);
		// The scripted model fixes the Finding only when its task names the Finding and where it is.
		t.steward.reply((context) => {
			const task = userText(context);
			return task.includes("The total starts at 1, so an empty list sums to 1.") && task.includes("src/sum.ts line 2")
				? toolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] })
				: toolCall("finish_steward", { summary: "The task names no Finding." });
		});
		t.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		t.steward.replyWithToolCall("finish_steward", { summary: "Fixed the Finding." });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");

		await t.forge.waitFor(() => t.forge.pushes.length === 1 && t.steward.pending === 0);
		const [commit] = await t.forge.commitsSince(REPO, pr.headRef, pr.headSha);
		expect(commit!.subject).toBe("Start the sum at 0");
		// The Steward works on the Finding once, however often the Policy is evaluated and the session is woken.
		const calls = t.steward.calls;
		await t.sendReview(pr, { author: "reviewer", state: "commented" });
		await t.settle();
		await pause(300);
		expect(t.steward.calls).toBe(calls);
		expect(t.forge.pushes).toHaveLength(1);
	});

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("does not wake the Steward session when the Check waits only on people", async () => {
		const { t, pr } = await waitingSession(2);
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Two people", paths: ["**"], verdict: { open_ship: "comments", seats: 2 } }],
		});
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		await t.settle();
		await pause(300);

		expect(t.steward.calls).toBe(0);
	});

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("does not wake the Steward session when the Review passes", async () => {
		const { t, pr } = await waitingSession(3);
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 3 },
					override: [{ if: "open-ship/code_review = pass", verdict: { seats: 2 } }],
				},
			],
		});
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		await t.settle();
		await pause(300);

		expect(t.steward.calls).toBe(0);
	});

	/** A Classifier that asks whether the change adds tests. */
	const HAS_TESTS = {
		version: 1,
		description: "Does the change add tests?",
		model: "classifier",
		prompt: "Answer yes when the change adds or updates a test for the code it changes.",
		outputs: { has_tests: { type: "criteria", values: ["yes", "no"] } },
	};

	/** A Policy that blocks a change with no tests. */
	function blockWithoutTests(mode: "enforce" | "observe") {
		return {
			version: 1,
			mode,
			rules: [
				{
					purpose: "Code changes need tests",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 1 },
					override: [{ if: "repo/has_tests = no", verdict: { open_ship: "blocks" } }],
				},
			],
		};
	}

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("wakes a running Steward session once per head commit when a custom Classifier blocks the Check", async () => {
		const { t, pr } = await waitingSession(4);
		t.forge.setClassifier(REPO, "has_tests", HAS_TESTS);
		t.forge.setPolicy(REPO, blockWithoutTests("enforce"));
		t.classifier.replyWithClassification({ has_tests: "no" });
		// The scripted model adds a test only when its task names the Classifier, its question and its answer.
		t.steward.reply((context) => {
			const task = userText(context);
			return task.includes("repo/has_tests") && task.includes("Does the change add tests?") && task.includes("has_tests = no")
				? toolCall("write", { path: "test/sum.test.ts", content: "// sum([]) is 0\n" })
				: toolCall("finish_steward", { summary: "The task names no Classifier." });
		});
		t.steward.replyWithToolCall("push", { message: "Add a test for sum" });
		t.steward.replyWithToolCall("finish_steward", { summary: "Added a test." });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Held by a policy rule");

		await t.forge.waitFor(() => t.forge.pushes.length === 1 && t.steward.pending === 0);
		const [commit] = await t.forge.commitsSince(REPO, pr.headRef, pr.headSha);
		expect(commit!.subject).toBe("Add a test for sum");
		const calls = t.steward.calls;
		await t.sendReview(pr, { author: "reviewer", state: "commented" });
		await t.settle();
		await pause(300);
		expect(t.steward.calls).toBe(calls);
	});

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("does not wake the Steward session for a custom Classifier in observe mode", async () => {
		const { t, pr } = await waitingSession(5);
		t.forge.setClassifier(REPO, "has_tests", HAS_TESTS);
		t.forge.setPolicy(REPO, blockWithoutTests("observe"));
		t.classifier.replyWithClassification({ has_tests: "no" });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, /observe mode/);
		await t.settle();
		await pause(300);

		expect(t.steward.calls).toBe(0);
	});
	/** A Classifier that rates how risky the change is. */
	const CHANGE_RISK = {
		version: 1,
		description: "How risky is this change to ship?",
		model: "classifier",
		prompt: "Answer high when the change touches billing, else low.",
		outputs: { risk: { type: "ordinal", values: ["low", "high"] } },
	};

	/** A Policy whose `low` answer asks for one Seat and whose `high` answer asks for two. */
	const SEATS_BY_RISK = {
		version: 1,
		mode: "enforce",
		rules: [
			{
				purpose: "Code changes",
				paths: ["**"],
				verdict: { open_ship: "comments", seats: [{ count: 1, from: ["humans", "!pr/authors"] }] },
				override: [{ if: "repo/change_risk = high", verdict: { seats: [{ count: 2, from: ["humans", "!pr/authors"] }] } }],
			},
		],
	};

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("does not wake the Steward session for a Classifier answer that already asks for the fewest Seats", async () => {
		const { t, pr } = await waitingSession(6);
		t.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		t.forge.setPolicy(REPO, SEATS_BY_RISK);
		t.classifier.replyWithClassification({ risk: "low" });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (0/1)");
		await t.settle();
		await pause(300);

		expect(t.steward.calls).toBe(0);
	});

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("wakes the Steward session for a Classifier answer when another answer asks for fewer Seats", async () => {
		const { t, pr } = await waitingSession(7);
		t.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		t.forge.setPolicy(REPO, SEATS_BY_RISK);
		t.classifier.replyWithClassification({ risk: "high" });
		let task = "";
		t.steward.reply((context) => {
			task = userText(context);
			return toolCall("finish_steward", { summary: "Only a person can decide the risk." });
		});
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (0/2)");

		await t.forge.waitFor(() => t.steward.calls === 1 && t.steward.pending === 0);
		expect(task).toContain("repo/change_risk");
		expect(task).toContain("How risky is this change to ship?");
		expect(task).toContain("risk = high");
		expect(t.forge.pushes).toHaveLength(0);
	});

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("wakes the Steward session for a Classifier answer when another answer reads a Classifier this evaluation never read", async () => {
		const { t, pr } = await waitingSession(8);
		t.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		// As in tutorial 05: `high` matches the first override, so the evaluation never reads `open-ship/code_review`.
		// With `low`, the second override reads it, and every answer of the Review asks for fewer Seats than `high`.
		t.forge.setPolicy(REPO, {
			...SEATS_BY_RISK,
			rules: [
				{
					...SEATS_BY_RISK.rules[0],
					override: [...SEATS_BY_RISK.rules[0]!.override, { if: "open-ship/code_review = pass", verdict: { open_ship: "approves" } }],
				},
			],
		});
		t.classifier.replyWithClassification({ risk: "high" });
		let task = "";
		t.steward.reply((context) => {
			task = userText(context);
			return toolCall("finish_steward", { summary: "Only a person can decide the risk." });
		});
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (0/2)");

		await t.forge.waitFor(() => t.steward.calls === 1 && t.steward.pending === 0);
		expect(task).toContain("repo/change_risk");
		expect(task).toContain("risk = high");
	});
});

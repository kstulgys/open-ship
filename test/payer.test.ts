import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_ENV, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { classificationMessage, findingsMessage, type ScriptedRole } from "./harness/scripted-models.ts";
import { type ConfigObject, RUNTIMES, type Runtime, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

// Each Run gets a Payer when it starts: the opener of the pull request for automatic Runs, and the person who started
// a Steward session for every round of it. A pull request that a bot opened has no Payer.

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };
const ENV = { ...DASHBOARD_ENV, ...SIGN_IN_KEY };
const REPO = "acme/app";

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/** The diff after a push that changes the pull request, so the Review of the new head commit reuses nothing. */
const PUSHED_DIFF = `diff --git a/src/sum.ts b/src/sum.ts
index 1111111..3333333 100644
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -1,3 +1,3 @@
 export function sum(values: number[]): number {
-	return values.reduce((a, b) => a + b, 0);
+	return values.reduce((a, b) => a + b, 1);
 }
`;

/** A Classifier that rates how risky a change is. */
const CHANGE_RISK = {
	version: 1,
	description: "How risky is this change to ship?",
	model: "classifier",
	prompt: "Rate how risky this change is to ship.",
	outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
};

/** Two people approve a change, or one person when the condition holds. */
function relaxOn(condition: string): Record<string, unknown> {
	return {
		version: 1,
		mode: "enforce",
		rules: [{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: "comments", seats: 2 }, override: [{ if: condition, verdict: { seats: 1 } }] }],
	};
}

/** Personal sign-ins on, with the fallback to the Instance Credential; every role has a model for "scripted-sub". */
function personalSignIns(c: ConfigObject): void {
	withDashboard(c);
	c.personal_sign_ins = {};
	for (const role of ["lens", "verifier", "steward", "classifier"]) c.model_roles[role].personal = { "scripted-sub": "scripted" };
}

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

async function start(): Promise<TestInstance> {
	instance = await startOn({ config: personalSignIns, env: ENV });
	return instance;
}

/** Connect a "scripted-sub" sign-in of `login` with the code `login`. */
async function connect(open: TestInstance, login: string): Promise<void> {
	await open.connectPersonalSignIn(login, "scripted-sub");
}

/** A pull request on a real git repository, for the Steward. */
function gitPullRequest(open: TestInstance, number: number): Promise<FakePullRequest> {
	return open.forge.addGitPullRequest(
		{ repo: REPO, number, author: "carol" },
		{ base: { "src/sum.ts": BASE_SUM, "README.md": "# app\n" }, head: { "src/sum.ts": BROKEN_SUM } },
	);
}

function toolCall(name: string, args: JsonObject) {
	return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

/** Script one Steward round on \`model\`: edit the file, push, finish. */
function scriptFix(model: ScriptedRole): void {
	model.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
	model.replyWithToolCall("push", { message: "Start the sum at 0" });
	model.replyWithToolCall("finish_steward", { summary: "The total started at 1. It starts at 0 now." });
}

/** Wait until the Steward session says that it waits. */
async function waiting(open: TestInstance, pr: FakePullRequest): Promise<void> {
	await open.forge.waitFor(() => open.forge.comments(REPO, pr.number).some((c) => /waits for/i.test(c.body)));
	await pause(200);
}

/** Wait until \`model\` took \`calls\` calls and has no reply left, then let the round end. */
async function roundDone(model: ScriptedRole, calls: number): Promise<void> {
	await vi.waitFor(() => expect(model.calls >= calls && model.pending === 0).toBe(true), { timeout: 10_000, interval: 20 });
	await pause(300);
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.each(RUNTIMES)("The Payer of an automatic Run is the opener of the pull request (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("an automatic Review on a pull request that a connected Member opened uses that Member's sign-in", async () => {
		const open = await start();
		await connect(open, "alice");
		open.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		open.subscription.fallback(() => findingsMessage([]));
		const pr = open.forge.addPullRequest({ repo: REPO, number: 1, author: "alice" });

		await open.sendPullRequest("opened", pr);
		await open.reviewCompleted(pr);

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(open.lens.calls).toBe(0);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("an open-ship/code_review Review that a Policy starts uses the opener's sign-in", async () => {
		const open = await start();
		await connect(open, "alice");
		await connect(open, "bob");
		open.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		open.forge.setPolicy(REPO, relaxOn("open-ship/code_review = pass"));
		open.subscription.fallback(() => findingsMessage([]));
		const opened = open.forge.addPullRequest({ repo: REPO, number: 2, author: "alice" });
		await open.sendPullRequest("opened", opened);
		await open.approvalsCheck(opened, "Passed with no approval from Open Ship");

		// The Repo config reviews no push, so the Policy starts the Review of the new head commit itself.
		const pushed = open.forge.push(opened, { headSha: "second2".padEnd(40, "0"), diff: PUSHED_DIFF });
		await open.sendPullRequest("synchronize", pushed);
		const check = await open.approvalsCheck(pushed, "Passed with no approval from Open Ship");

		expect(check.output?.summary).toContain("\`open-ship/code_review\`: pass");
		expect(open.forge.checks(REPO).filter((c) => c.name === "Open Ship Review" && c.headSha === pushed.headSha)).toHaveLength(1);
		expect(open.subscription.accessTokens).toEqual(["access-alice", "access-alice"]);
		expect(open.lens.calls).toBe(0);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("a custom Classifier run uses the opener's sign-in", async () => {
		const open = await start();
		await connect(open, "alice");
		open.forge.setPolicy(REPO, relaxOn("repo/change_risk <= medium"));
		open.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		open.subscription.reply(classificationMessage({ risk: "low" }));
		const pr = open.forge.addPullRequest({ repo: REPO, number: 3, author: "alice" });

		await open.sendPullRequest("opened", pr);
		const check = await open.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(check.output?.summary).toContain("\`repo/change_risk\`: risk = low");
		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(open.classifier.calls).toBe(0);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("a pull request that a bot opened uses the Instance Credential for every Run", async () => {
		const open = await start();
		// The rule goes by the type of the GitHub account: a bot account with a sign-in still does not pay.
		await connect(open, "deploy-bot");
		open.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		open.forge.setPolicy(REPO, relaxOn("open-ship/code_review = pass AND repo/change_risk <= medium"));
		open.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		open.classifier.fallback(() => classificationMessage({ risk: "low" }));
		const opened = open.forge.addPullRequest({ repo: REPO, number: 4, author: "deploy-bot", authorType: "Bot" });
		// Open Ship does not approve a pull request that a bot opened: one person must, once both conditions hold.
		await open.sendPullRequest("opened", opened);
		await open.approvalsCheck(opened, "Waiting on human review from any person (0/1)");

		const pushed = open.forge.push(opened, { headSha: "second4".padEnd(40, "0"), diff: PUSHED_DIFF });
		await open.sendPullRequest("synchronize", pushed);
		await open.approvalsCheck(pushed, "Waiting on human review from any person (0/1)");

		// The automatic Review, the Review that the Policy started, and one Classifier run for each head commit.
		expect(open.lens.calls).toBe(2);
		expect(open.classifier.calls).toBe(2);
		expect(open.subscription.accessTokens).toEqual([]);
	});
});

describe.each(RUNTIMES)("The Payer of a review always subscription is the person who commented it (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("the Reviews on later pushes use the commenter's sign-in, not the opener's", async () => {
		const open = await start();
		await connect(open, "alice");
		await connect(open, "bob");
		open.forge.setRepoConfig(REPO, { review: { trigger: "manual" } });
		open.subscription.fallback(() => findingsMessage([]));
		const pr = open.forge.addPullRequest({ repo: REPO, number: 21, author: "bob" });
		await open.sendComment(pr, "@open-ship review always", { author: "alice" });
		await open.reviewCompleted(pr);

		const pushed = open.forge.push(pr, { headSha: "second21".padEnd(40, "0"), diff: PUSHED_DIFF });
		await open.sendPullRequest("synchronize", pushed);
		await open.reviewCompleted(pushed);

		expect(open.subscription.accessTokens).toEqual(["access-alice", "access-alice"]);
		expect(open.lens.calls).toBe(0);
	});
});

describe.each(RUNTIMES)("The Payer of a Review from the re-run button is the person who clicked it (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("the re-run uses the clicker's sign-in, and the Check names the clicker as Payer", async () => {
		const open = await start();
		await connect(open, "alice");
		await connect(open, "bob");
		open.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		open.subscription.fallback(() => findingsMessage([]));
		const pr = open.forge.addPullRequest({ repo: REPO, number: 22, author: "bob" });
		await open.sendPullRequest("opened", pr);
		await open.reviewCompleted(pr);
		await open.settle();
		const check = open.forge.checks(REPO).find((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha)!;
		expect(check.output?.summary).toContain("Paid by @bob");

		await open.sendCheckRerun(pr, check, { author: "alice" });
		await open.forge.waitFor((f) => f.reviews(REPO, 22).length === 2 && f.checks(REPO).find((c) => c.id === check.id)?.status === "completed");

		expect(open.subscription.accessTokens).toEqual(["access-bob", "access-alice"]);
		expect(open.forge.checks(REPO).find((c) => c.id === check.id)?.output?.summary).toContain("Paid by @alice");
	});
});

describe.each(RUNTIMES)("The Payer of a Steward session is the person who started it (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("a session started with the label uses that Member's sign-in in every round, after another Member's instruction and after a restart", async () => {
		const open = await start();
		await connect(open, "alice");
		await connect(open, "bob");
		const pr = await gitPullRequest(open, 11);
		await open.sendLabel("labeled", pr, "open-ship-steward", { author: "alice" });
		await waiting(open, pr);

		scriptFix(open.subscription);
		open.forge.addCheckFailure(REPO, pr.headSha, { name: "test", log: "FAIL test/sum.test.ts > sum of no values" });
		await open.sendCheckRun(pr, { name: "test", conclusion: "failure" });
		await open.forge.waitFor((f) => f.pushes.length === 1);
		await roundDone(open.subscription, 3);

		// Bob's instruction steers the next round; Alice still pays for it.
		open.subscription.reply(toolCall("finish_steward", { summary: "Nothing to do." }));
		await open.sendComment(pr, "@open-ship check the README", { author: "bob" });
		await roundDone(open.subscription, 4);

		await open.restart();
		open.subscription.reply(toolCall("finish_steward", { summary: "Nothing to do." }));
		await open.sendComment(pr, "@open-ship check the README again", { author: "bob" });
		await roundDone(open.subscription, 5);

		expect(open.subscription.accessTokens).toEqual(Array(5).fill("access-alice"));
		expect(open.steward.calls).toBe(0);
	});

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("a session started with @open-ship steward has the commenter as Payer", async () => {
		const open = await start();
		await connect(open, "alice");
		await connect(open, "bob");
		const pr = await gitPullRequest(open, 12);
		await open.sendComment(pr, "@open-ship steward", { author: "bob" });
		await waiting(open, pr);

		scriptFix(open.subscription);
		open.forge.addCheckFailure(REPO, pr.headSha, { name: "test", log: "FAIL test/sum.test.ts > sum of no values" });
		await open.sendCheckRun(pr, { name: "test", conclusion: "failure" });
		await open.forge.waitFor((f) => f.pushes.length === 1);
		await roundDone(open.subscription, 3);

		expect(open.subscription.accessTokens).toEqual(Array(3).fill("access-bob"));
		expect(open.steward.calls).toBe(0);
	});
});

import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf } from "./harness/approvals.ts";
import { type FakePullRequest, forgeHttpError } from "./harness/fake-forge.ts";
import { classificationMessage, userText } from "./harness/scripted-models.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const DEF = ".open-ship/classifiers/change_risk/def.yml";

/** A Classifier that rates how risky a change is. */
const CHANGE_RISK = {
	version: 1,
	description: "How risky is this change to ship?",
	model: "classifier",
	prompt: "Rate how risky this change is to ship. high: it touches sign-in or billing.",
	outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
};

/** Two people approve a change, or one person when the change is not risky. */
function relaxOn(condition: string): Record<string, unknown> {
	return {
		version: 1,
		mode: "enforce",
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

describe.each(RUNTIMES)("Custom Classifiers (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: Record<string, unknown>, classifiers: Record<string, Record<string, unknown>> = { change_risk: CHANGE_RISK }) {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, policy);
		for (const [name, definition] of Object.entries(classifiers)) t.forge.setClassifier(REPO, name, definition);
		return t;
	}

	async function open(t: TestInstance, number: number, extra: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, ...extra });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	it("runs the Classifier on the head commit and lets its answer relax a Rule", async () => {
		const t = await start(relaxOn("repo/change_risk <= medium"));
		// The scripted Classifier answers low only when its task carries the Classifier's prompt and the changed file.
		t.classifier.reply((context) => {
			const task = userText(context);
			const sawAll = task.includes("Rate how risky this change is to ship.") && task.includes("src/sum.ts");
			return classificationMessage({ risk: sawAll ? "low" : "high" });
		});
		const pr = await open(t, 1);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(check.conclusion).toBe("success");
		expect(check.output?.summary).toContain("`repo/change_risk`: risk = low");
		expect(t.classifier.calls).toBe(1);
	});

	it("keeps the Rule's own Verdict when the answer does not meet the override", async () => {
		const t = await start(relaxOn("repo/change_risk <= medium"));
		t.classifier.replyWithClassification({ risk: "high" });
		const pr = await open(t, 2);

		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(check.output?.summary).toContain("`repo/change_risk`: risk = high");
	});

	it("lists the errors of a Classifier definition that a pull request changes, and refuses the reserved words", async () => {
		const t = await start(relaxOn("repo/change_risk <= medium"));
		const pr = t.forge.addPullRequest({ repo: REPO, number: 3, diff: diffOf(DEF) });
		t.forge.setFile(
			REPO,
			pr.headSha,
			DEF,
			stringify({
				version: 1,
				description: "How risky is this change?",
				model: "classifier",
				prompt: "Rate the risk.",
				outputs: {
					complete: { type: "criteria", values: ["yes", "no"] },
					risk: { type: "ordinal", values: ["low", "true", "false", "error", "incomplete"] },
				},
				budget: { time: 0 },
				tools: ["labels"],
				color: "red",
			}),
		);
		await t.sendPullRequest("opened", pr);

		const check = await t.approvalsCheck(pr, "This change breaks a policy file");
		expect(check.conclusion).toBe("failure");
		const [comment] = t.forge.comments(REPO, 3);
		expect(comment!.body).toContain(".open-ship/classifiers/change_risk/");
		for (const key of ["outputs.complete", "outputs.risk.values[1]", "outputs.risk.values[2]", "outputs.risk.values[3]", "outputs.risk.values[4]", "budget.time", "tools[0]", "color"]) {
			expect(comment!.body).toContain(`\`${key}\``);
		}
		expect(comment!.body).toMatch(/8 errors/);
		expect(t.classifier.calls).toBe(0);
	});

	it("cannot use a Policy that reads a Classifier with no definition, or compares with a word the Classifier never answers", async () => {
		const t = await start({
			...relaxOn("repo/change_risk = huge"),
			rules: [
				...(relaxOn("repo/change_risk = huge").rules as unknown[]),
				{ purpose: "Docs", paths: ["docs/**"], verdict: { open_ship: "approves" }, override: [{ if: "repo/typo_check = pass", verdict: { seats: 0 } }] },
			],
		});
		const pr = await open(t, 4);

		const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
		expect(check.output?.summary).toContain("huge is not an answer of repo/change_risk.risk");
		expect(check.output?.summary).toContain(".open-ship/classifiers/typo_check/def.yml");
	});

	it("gives error when a run takes longer than its time budget, and an override on = error handles it", async () => {
		const t = await start(
			{
				version: 1,
				mode: "enforce",
				rules: [
					{
						purpose: "Code changes",
						paths: ["**"],
						verdict: { open_ship: "comments", seats: 2 },
						override: [
							{ if: "repo/change_risk = error", verdict: { seats: 3 } },
							{ if: "repo/change_risk <= medium", verdict: { seats: 1 } },
						],
					},
				],
			},
			{ change_risk: { ...CHANGE_RISK, budget: { time: 60, cost: 5 } } },
		);
		const hung = t.classifier.hang();
		const pr = await open(t, 5);
		await hung.reached;
		await t.approvalsCheck(pr, "Waiting on repo/change_risk");

		t.clock.advance(61_000);

		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/3)");
		expect(check.output?.summary).toContain("`repo/change_risk`: no result (error): the run took longer than its budget of 60 s");
	});

	it("gives incomplete when a run ends with no answer, and a Rule's own if that needs it fails the Check", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Low risk only", paths: ["**"], if: "repo/change_risk = low", verdict: { open_ship: "comments", seats: 1 } }],
		});
		t.classifier.reply(fauxAssistantMessage("It looks fine to me."));
		const pr = await open(t, 6);

		const check = await t.approvalsCheck(pr, "A classifier had no result");
		expect(check.conclusion).toBe("failure");
		expect(check.output?.summary).toContain("`repo/change_risk`: no result (incomplete)");
	});

	it("gives error when a step of the run fails, fails the Check in Enforce mode and shows the error", async () => {
		const t = await start(
			{
				version: 1,
				mode: "enforce",
				rules: [{ purpose: "Low risk only", paths: ["**"], if: "repo/change_risk = low", verdict: { open_ship: "comments", seats: 1 } }],
			},
			{ change_risk: { ...CHANGE_RISK, tools: ["code"] } },
		);
		t.forge.failNext("downloadCommit", forgeHttpError(422, "Unprocessable Entity"));
		const pr = await open(t, 20);

		const check = await t.approvalsCheck(pr, "A classifier had no result");
		expect(check.conclusion).toBe("failure");
		expect(check.output?.summary).toContain("`repo/change_risk`: no result (error): the run did not finish: 422 Unprocessable Entity");
		expect(t.classifier.calls).toBe(0);
	});

	it("gives error when a transient error does not pass, and the Check is neutral in Observe mode", async () => {
		const t = await start(
			{
				version: 1,
				mode: "observe",
				rules: [{ purpose: "Low risk only", paths: ["**"], if: "repo/change_risk = low", verdict: { open_ship: "comments", seats: 1 } }],
			},
			{ change_risk: { ...CHANGE_RISK, tools: ["code"] } },
		);
		t.forge.failNext("downloadCommit", forgeHttpError(503, "Service Unavailable"), 10);
		const pr = await open(t, 21);

		// The retries wait on the Instance clock.
		const ticking = setInterval(() => t.clock.advance(60_000), 20);
		let check;
		try {
			check = await t.approvalsCheck(pr, "(observe mode) A classifier had no result");
		} finally {
			clearInterval(ticking);
		}
		expect(check.conclusion).toBe("neutral");
		expect(check.output?.summary).toContain("`repo/change_risk`: no result (error): the run did not finish: 503 Service Unavailable");
	});

	it("runs an advisory Classifier and shows its answer, but changes no Verdict", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [
				{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: "comments", seats: 1 } },
				{ purpose: "Try the risk rating", paths: ["src/**"], advisory: ["repo/change_risk"] },
			],
		});
		t.classifier.replyWithClassification({ risk: "high" });
		const pr = await open(t, 8);

		// An evaluation writes the results comment before the Check: wait for the Check that shows the answer.
		await t.forge.waitFor((f) => f.checks(REPO).some((c) => c.headSha === pr.headSha && c.name === "Open Ship Approvals" && c.output?.summary?.includes("`repo/change_risk`: risk = high") === true));
		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(check.output?.summary).toContain("Advisory Classifiers");
		expect(check.output?.summary).toContain("`repo/change_risk`: risk = high");
		expect(t.classifier.calls).toBe(1);
	});

	it("caches the answer for the head commit, and `@open-ship approvals rerun` runs the Classifier again", async () => {
		const t = await start(relaxOn("repo/change_risk <= medium"));
		t.classifier.replyWithClassification({ risk: "low" });
		const pr = await open(t, 9);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		await t.sendReview(pr, { author: "reviewer", state: "commented" });
		await t.settle();
		expect(t.classifier.calls).toBe(1);

		t.classifier.replyWithClassification({ risk: "high" });
		await t.sendComment(pr, "@open-ship approvals rerun");

		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(t.classifier.calls).toBe(2);
	});

	it("the re-run button on the Approvals Check runs the Classifier again, as `@open-ship approvals rerun` does", async () => {
		const t = await start(relaxOn("repo/change_risk <= medium"));
		t.classifier.replyWithClassification({ risk: "low" });
		const pr = await open(t, 30);
		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		t.forge.setPermission(REPO, "visitor", "read");
		await t.sendCheckRerun(pr, check, { author: "visitor" });
		await t.settle();
		expect(t.classifier.calls).toBe(1);

		t.classifier.replyWithClassification({ risk: "high" });
		await t.sendCheckRerun(pr, check);

		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(t.classifier.calls).toBe(2);
	});

	it("fills a Seat from `@open-ship approve` on the latest or the named commit, and an edit or delete takes it back", async () => {
		const t = await start(
			{ version: 1, mode: "enforce", rules: [{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: "comments", seats: [{ count: 1, from: ["humans", "!pr/authors"] }] } }] },
			{},
		);
		const pr = await open(t, 10, { headSha: "c0ffee".padEnd(40, "1") });
		const waiting = "Waiting on human review from any person who is not an author (0/1)";
		await t.approvalsCheck(pr, waiting);

		const first = await t.sendComment(pr, "@open-ship approve");
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		await t.sendCommentEdit(pr, first.commentId, "@open-ship approve", "@open-ship approve (I read it twice)");
		await t.approvalsCheck(pr, waiting);

		const named = await t.sendComment(pr, `@open-ship approve ${pr.headSha.slice(0, 7)}`);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		await t.sendCommentDelete(pr, named.commentId, `@open-ship approve ${pr.headSha.slice(0, 7)}`);
		await t.approvalsCheck(pr, waiting);

		// An approval of another commit fills no Seat on this one, and neither does one from a person who cannot push.
		await t.sendComment(pr, "@open-ship approve 1234567");
		t.forge.setPermission(REPO, "visitor", "read");
		await t.sendComment(pr, "@open-ship approve", { author: "visitor" });
		await t.settle();
		await t.approvalsCheck(pr, waiting);
	});

	it("counts no Classifier answer on a fork pull request until a maintainer vouches for the commit", async () => {
		const t = await start(relaxOn("repo/change_risk <= medium"));
		const pr = await open(t, 11, { fork: true, headSha: "f00d".padEnd(40, "2") });

		const check = await t.approvalsCheck(pr, "Waiting on a maintainer to vouch for this commit");
		expect(check.output?.summary).toContain("vouches for the commit");
		t.forge.setPermission(REPO, "outsider", "read");
		await t.sendComment(pr, `@open-ship approvals rerun ${pr.headSha}`, { author: "outsider" });
		await t.sendComment(pr, "@open-ship approvals rerun");
		await t.settle();
		await t.approvalsCheck(pr, "Waiting on a maintainer to vouch for this commit");
		expect(t.classifier.calls).toBe(0);

		t.classifier.replyWithClassification({ risk: "low" });
		await t.sendComment(pr, `@open-ship approvals rerun ${pr.headSha}`);

		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(t.classifier.calls).toBe(1);
	});

	it("finishes a Classifier run that a restart cut off, and writes one Check and one results comment", async () => {
		const t = await start(relaxOn("repo/change_risk <= medium"));
		const hung = t.classifier.hang();
		const pr = await open(t, 12);
		await hung.reached;
		await t.approvalsCheck(pr, "Waiting on repo/change_risk");

		await t.stop();
		t.classifier.replyWithClassification({ risk: "medium" });
		await t.boot();

		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(t.forge.checks(REPO).filter((c) => c.headSha === pr.headSha && c.name === "Open Ship Approvals")).toHaveLength(1);
		expect(t.forge.comments(REPO, 12).filter((c) => c.body.startsWith("**Open Ship Approvals**"))).toHaveLength(1);
	});

	it("stops a run that passes its cost budget, and an override on = incomplete handles it", async () => {
		const t = await start(
			{
				version: 1,
				mode: "enforce",
				rules: [
					{
						purpose: "Code changes",
						paths: ["**"],
						verdict: { open_ship: "comments", seats: 1 },
						override: [
							{ if: "repo/change_risk = incomplete", verdict: { open_ship: "blocks" } },
							{ if: "repo/change_risk = low", verdict: { seats: 0 } },
						],
					},
				],
			},
			{ change_risk: { ...CHANGE_RISK, budget: { cost: 0.001 } } },
		);
		t.classifier.prices = { input: 1_000_000, output: 1_000_000 };
		t.classifier.replyWithClassification({ risk: "low" });
		const pr = await open(t, 7);

		const check = await t.approvalsCheck(pr, "Held by a policy rule");
		expect(check.output?.summary).toContain("`repo/change_risk`: no result (incomplete)");
	});
});

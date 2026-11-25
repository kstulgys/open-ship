import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { classificationMessage, userText } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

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

describe("Custom Classifiers", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: Record<string, unknown>, classifiers: Record<string, Record<string, unknown>> = { change_risk: CHANGE_RISK }) {
		const t = (instance = await TestInstance.start());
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
		const prompts: string[] = [];
		t.classifier.reply((context) => {
			prompts.push(userText(context));
			return classificationMessage({ risk: "low" });
		});
		const pr = await open(t, 1);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(check.conclusion).toBe("success");
		expect(check.output?.summary).toContain("`repo/change_risk`: risk = low");
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("Rate how risky this change is to ship.");
		expect(prompts[0]).toContain("src/sum.ts");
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
				tools: ["comment"],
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
		expect(check.output?.summary).toContain("`repo/change_risk`: no result (error)");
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

		await t.forge.waitFor((f) => f.comments(REPO, 8).some((c) => c.body.includes("`repo/change_risk`: risk = high")));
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

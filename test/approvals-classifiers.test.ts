import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { classificationMessage, userText } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";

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
});

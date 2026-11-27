import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { classificationMessage, userText } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";

/** A Classifier that rates how risky a change is, and reads it more closely at a greater depth. */
function changeRisk(merge?: string): Record<string, unknown> {
	return {
		version: 1,
		description: "How risky is this change to ship?",
		model: "classifier",
		prompt: "Rate how risky this change is to ship.",
		inputs: { depth: { description: "How closely to read the change", min: 1, max: 5, default: 1, ...(merge && { merge }) } },
		outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
	};
}

/** Two Rules on the same files, each of which asks the Classifier at its own depth. */
function twoDepths(first: number, second: number): Record<string, unknown> {
	return {
		version: 1,
		mode: "enforce",
		rules: [
			{
				purpose: "Code changes",
				paths: ["**"],
				verdict: { open_ship: "comments", seats: 2 },
				override: [{ if: `repo/change_risk(depth=${first}) <= medium`, verdict: { seats: 1 } }],
			},
			{
				purpose: "Source changes",
				paths: ["src/**"],
				verdict: { open_ship: "comments", seats: 2 },
				override: [{ if: `repo/change_risk(depth=${second}) <= medium`, verdict: { seats: 1 } }],
			},
		],
	};
}

describe("Classifier inputs", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: Record<string, unknown>, classifiers: Record<string, Record<string, unknown>>): Promise<TestInstance> {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, policy);
		for (const [name, definition] of Object.entries(classifiers)) t.forge.setClassifier(REPO, name, definition);
		return t;
	}

	async function open(t: TestInstance, number: number): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	/** Answer every run low, and keep the input lines that each run was given. */
	function answerLow(t: TestInstance): string[] {
		const asked: string[] = [];
		t.classifier.fallback((context) => {
			asked.push(/depth: (\d+)/.exec(userText(context))?.[0] ?? "no depth");
			return classificationMessage({ risk: "low" });
		});
		return asked;
	}

	it("runs the Classifier once for each value that two Rules ask for when the input has no merge", async () => {
		const t = await start(twoDepths(2, 4), { change_risk: changeRisk() });
		const asked = answerLow(t);
		const pr = await open(t, 1);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(t.classifier.calls).toBe(2);
		expect([...asked].sort()).toEqual(["depth: 2", "depth: 4"]);
		expect(check.output?.summary).toContain("`repo/change_risk(depth=2)`: risk = low");
		expect(check.output?.summary).toContain("`repo/change_risk(depth=4)`: risk = low");
	});

	it("runs the Classifier once, with the higher value, when the input merges with max", async () => {
		const t = await start(twoDepths(2, 4), { change_risk: changeRisk("max") });
		const asked = answerLow(t);
		const pr = await open(t, 2);

		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(t.classifier.calls).toBe(1);
		expect(asked).toEqual(["depth: 4"]);
	});
});

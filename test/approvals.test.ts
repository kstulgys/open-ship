import { afterEach, describe, expect, it } from "vitest";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";

describe("Approvals", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: string | Record<string, unknown>): Promise<TestInstance> {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, policy);
		return t;
	}

	it("in Observe mode reports what the Policy asks for, ends neutral and never approves", async () => {
		const t = await start({
			version: 1,
			mode: "observe",
			rules: [{ purpose: "Every change needs two people", paths: ["**"], verdict: { open_ship: "approves", seats: 2 } }],
		});
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });

		await t.sendPullRequest("opened", pr);
		const check = await t.approvalsCheck(pr);

		expect(check.status).toBe("completed");
		expect(check.conclusion).toBe("neutral");
		expect(check.output?.title).toBe("(observe mode) Waiting on human review from any person (1/2)");
		expect(t.forge.approvals(REPO, 1)).toEqual([]);
	});
});

import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { rule } from "./harness/approvals.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";

describe("Merge queue stamp", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: Record<string, unknown>): Promise<TestInstance> {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, policy);
		return t;
	}

	/** Open a pull request and wait for its Approvals Check, with this title. */
	async function opened(t: TestInstance, number: number, title: string, fields: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, ...fields });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, title);
		return pr;
	}

	it("passes a merge group whose pull requests each pass the Approvals Check", async () => {
		const t = await start({ version: 1, mode: "enforce", rules: [rule("Every change", ["**"], "approves")] });
		const first = await opened(t, 1, "Passed and approved by Open Ship");
		const second = await opened(t, 2, "Passed and approved by Open Ship");
		const group = t.forge.addMergeGroup([first, second]);

		const response = await t.sendMergeGroup(group);
		const stamp = await t.mergeQueueStamp(group);

		expect(response.status).toBe(202);
		expect(stamp).toMatchObject({ status: "completed", conclusion: "success", output: { title: "Stamped for merge queue" } });
		expect(stamp.output?.summary).toContain("#1");
		expect(stamp.output?.summary).toContain("#2");
	});
});

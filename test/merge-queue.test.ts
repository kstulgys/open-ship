import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { diffOf, rule } from "./harness/approvals.ts";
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
	it("fails a merge group with a pull request that the Policy holds, and names it", async () => {
		const t = await start({
			version: 1,
			mode: "enforce",
			rules: [rule("Docs are routine", ["docs/**"], "approves"), rule("Payments stay with people", ["src/payments/**"], "blocks")],
		});
		const docs = await opened(t, 1, "Passed and approved by Open Ship", { diff: diffOf("docs/guide.md") });
		const payments = await opened(t, 2, "Held by a policy rule", { diff: diffOf("src/payments/charge.ts") });
		const group = t.forge.addMergeGroup([docs, payments]);

		await t.sendMergeGroup(group);
		const stamp = await t.mergeQueueStamp(group);

		expect(stamp).toMatchObject({
			status: "completed",
			conclusion: "failure",
			output: { title: "Not stamped: the Approvals Check of #2 does not pass" },
		});
		expect(stamp.output?.summary).toContain("Held by a policy rule");
	});

	it("gives a neutral stamp in Observe mode", async () => {
		const t = await start({ version: 1, mode: "observe", rules: [rule("Every change", ["**"], "approves")] });
		const first = await opened(t, 1, "(observe mode) Passed and approved by Open Ship");
		const second = await opened(t, 2, "(observe mode) Passed and approved by Open Ship");
		const group = t.forge.addMergeGroup([first, second]);

		await t.sendMergeGroup(group);
		const stamp = await t.mergeQueueStamp(group);

		expect(stamp).toMatchObject({ status: "completed", conclusion: "neutral", output: { title: "(observe mode) Stamped for merge queue" } });
	});

	it("posts nothing twice when GitHub delivers the same merge_group event again", async () => {
		const t = await start({ version: 1, mode: "enforce", rules: [rule("Every change", ["**"], "approves")] });
		const first = await opened(t, 1, "Passed and approved by Open Ship");
		const second = await opened(t, 2, "Passed and approved by Open Ship");
		const group = t.forge.addMergeGroup([first, second]);

		await Promise.all([t.sendMergeGroup(group, { deliveryId: "queue-delivery" }), t.sendMergeGroup(group, { deliveryId: "queue-delivery" })]);
		await t.mergeQueueStamp(group, "Stamped for merge queue");
		// A new head commit with no Approvals Check: a second stamp would no longer pass.
		t.forge.push(second, { headSha: "pushed2".padEnd(40, "0") });
		await t.sendMergeGroup(group, { deliveryId: "queue-delivery" });
		await t.settle();

		const stamps = t.forge.checks(REPO).filter((c) => c.headSha === group.headSha);
		expect(stamps).toHaveLength(1);
		expect(stamps[0]!.output?.title).toBe("Stamped for merge queue");
	});

	it("posts no stamp in a Repo with no Policy", async () => {
		const t = (instance = await TestInstance.start());
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		const group = t.forge.addMergeGroup([pr]);

		await t.sendMergeGroup(group);
		await t.settle();

		expect(t.forge.checks(REPO).filter((c) => c.headSha === group.headSha)).toEqual([]);
	});
});

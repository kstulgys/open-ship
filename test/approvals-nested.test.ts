import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf, rule } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";
const BILLING_POLICY = "services/billing/.open-ship/approvals.yml";

describe("Nested Policies", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** Write a Nested Policy in `folder` on the default branch. */
	function setNestedPolicy(t: TestInstance, folder: string, policy: Record<string, unknown>, ref = "main"): void {
		t.forge.setFile(REPO, ref, `${folder}/.open-ship/approvals.yml`, stringify(policy));
	}

	async function open(t: TestInstance, number: number, ...paths: string[]): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, diff: diffOf(...paths) });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	it("lets the nearest Policy decide for a file in its folder, with paths relative to that folder", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
		setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [rule("Billing code is routine", ["src/**"], "approves")] });

		const billing = await open(t, 1, "services/billing/src/charge.ts");
		const check = await t.approvalsCheck(billing, "Passed and approved by Open Ship");
		expect(check.conclusion).toBe("success");
		expect(check.output?.summary).toContain("Billing code is routine");
		expect(check.output?.summary).not.toContain("Two people");

		const other = await open(t, 2, "services/search/src/query.ts");
		await t.approvalsCheck(other, "Waiting on human review from any person (1/2)");
	});
});

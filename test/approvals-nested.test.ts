import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf, rule } from "./harness/approvals.ts";
import { type FakePullRequest, forgeHttpError } from "./harness/fake-forge.ts";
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
	it("still applies a root Rule with nested: inherit under a Nested Policy", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [
				rule("Two people", ["**"], "approves", 2),
				{ ...rule("Migrations need a person who did not write them", ["**/migrations/**"], "comments", [{ count: 1, from: ["humans", "!pr/authors"] }]), nested: "inherit" },
			],
		});
		setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [rule("Billing is routine", ["**"], "approves")] });

		const pr = await open(t, 1, "services/billing/migrations/001.sql");
		const check = await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (0/1)");
		expect(check.output?.summary).toContain("Billing is routine");
		expect(check.output?.summary).toContain("Migrations need a person who did not write them");
		expect(check.output?.summary).not.toContain("Two people");

		await t.sendReview(pr, { author: "reviewer", state: "approved" });
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
	});

	it("lets a Rule write nested: overwrite under a Policy whose Rules inherit", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			nested: "inherit",
			rules: [{ ...rule("Two people", ["**"], "approves", 2), nested: "overwrite" }, rule("Nothing ships on Fridays", ["**/deploy/**"], "blocks")],
		});
		setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [rule("Billing is routine", ["**"], "approves")] });

		const routine = await open(t, 1, "services/billing/src/charge.ts");
		await t.approvalsCheck(routine, "Passed and approved by Open Ship");
		const deploy = await open(t, 2, "services/billing/deploy/prod.yml");
		await t.approvalsCheck(deploy, "Held by a policy rule");
	});

	it("does not count a root Policy in Observe mode under a Nested Policy in Enforce mode", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "observe", rules: [{ ...rule("Frozen", ["**"], "blocks"), nested: "inherit" }] });
		setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [rule("Billing is routine", ["**"], "approves")] });

		const billing = await open(t, 1, "services/billing/src/charge.ts");
		const check = await t.approvalsCheck(billing, "Passed and approved by Open Ship");
		expect(check.conclusion).toBe("success");
		expect(check.output?.summary).not.toContain("Frozen");

		const other = await open(t, 2, "docs/guide.md");
		const observed = await t.approvalsCheck(other, "(observe mode) Held by a policy rule");
		expect(observed.conclusion).toBe("neutral");
	});

	it("lets an enforcing root Policy decide under a Nested Policy in Observe mode", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
		setNestedPolicy(t, "services/billing", { version: 1, mode: "observe", rules: [rule("Billing is routine", ["**"], "approves")] });

		const pr = await open(t, 1, "services/billing/src/charge.ts");
		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(check.output?.summary).not.toContain("Billing is routine");
	});

	it("gives a Nested Policy the locals of the Policies above it, and its own local of the same name wins", async () => {
		const t = (instance = await TestInstance.start());
		const owners = (login: string) => ({ verdict: { open_ship: "comments", seats: [{ count: 1, from: [login] }] } });
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			locals: { owner: owners("lead"), platform: owners("platform-lead") },
			rules: [rule("Two people", ["**"], "approves", 2)],
		});
		setNestedPolicy(t, "services", { version: 1, mode: "enforce", locals: { owner: owners("services-lead") }, rules: [] });
		setNestedPolicy(t, "services/billing", {
			version: 1,
			mode: "enforce",
			rules: [
				{ purpose: "Billing code", paths: ["src/**"], use: ["@owner"] },
				{ purpose: "Billing infra", paths: ["infra/**"], use: ["@platform"] },
			],
		});

		const code = await open(t, 1, "services/billing/src/charge.ts");
		await t.approvalsCheck(code, "Waiting on human review from @services-lead (0/1)");
		const infra = await open(t, 2, "services/billing/infra/main.tf");
		await t.approvalsCheck(infra, "Waiting on human review from @platform-lead (0/1)");
	});

	it("cannot use a Nested Policy with errors on the default branch, and names it", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
		setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [{ purpose: "Billing", paths: ["**"], use: ["@missing"] }] });

		const pr = await open(t, 1, "services/billing/src/charge.ts");
		const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
		expect(check.output?.summary).toContain(BILLING_POLICY);
		expect(check.output?.summary).toContain("@missing is not a local");

		const other = await open(t, 2, "docs/guide.md");
		await t.approvalsCheck(other, "Waiting on human review from any person (1/2)");
	});

	describe("a pull request that changes a Nested Policy", () => {
		async function changeBilling(t: TestInstance, number: number, policy: string): Promise<FakePullRequest> {
			const pr = t.forge.addPullRequest({ repo: REPO, number, diff: diffOf(BILLING_POLICY) });
			t.forge.setFile(REPO, pr.headSha, BILLING_POLICY, policy);
			await t.sendPullRequest("opened", pr);
			return pr;
		}

		it("gets the Policy errors comment when the new file has errors", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", locals: { strict: { verdict: { open_ship: "comments", seats: 1 } } }, rules: [rule("Routine", ["**"], "approves")] });
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", locals: { strict: { verdict: { open_ship: "comments", seats: 1 } } }, rules: [rule("Routine", ["**"], "approves")] }, "head1".padEnd(40, "0"));
			const pr = await changeBilling(t, 1, stringify({ version: 1, mode: "enforce", rules: [{ purpose: "Billing", paths: ["**"], use: ["@strict"], nested: "sideways" }] }));

			const check = await t.approvalsCheck(pr, "This change breaks a policy file");
			expect(check.conclusion).toBe("failure");
			const [comment] = t.forge.comments(REPO, 1);
			expect(comment!.body).toContain(`\`${BILLING_POLICY}\` in this pull request has 1 error`);
			expect(comment!.body).toContain("`rules[0].nested`: must be one of overwrite, inherit");
		});

		it("needs a person who is not an author, whatever the Policy says", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			const pr = await changeBilling(t, 1, stringify({ version: 1, mode: "enforce", rules: [rule("Billing is routine", ["**"], "approves")] }));

			const check = await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (0/1)");
			expect(check.output?.summary).toContain("Protected files need a person");
			expect(t.forge.comments(REPO, 1)).toEqual([]);
		});
	});

	describe("The Check mode under a root Policy in Observe mode", () => {
		function observeRootEnforcingBilling(t: TestInstance): void {
			t.forge.setPolicy(REPO, { version: 1, mode: "observe", rules: [rule("Routine", ["**"], "approves")] });
			setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [rule("Billing is routine", ["**"], "approves")] });
		}

		it("fails a change too large to evaluate when an enforcing Nested Policy holds a changed file", async () => {
			const t = (instance = await TestInstance.start());
			observeRootEnforcingBilling(t);
			const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: diffOf("services/billing/src/charge.ts"), changedFiles: 2000 });
			await t.sendPullRequest("opened", pr);

			const check = await t.approvalsCheck(pr, "Change too large to evaluate");
			expect(check.conclusion).toBe("failure");
		});

		it("fails an evaluation that did not finish when an enforcing Nested Policy holds a changed file", async () => {
			const t = (instance = await TestInstance.start());
			observeRootEnforcingBilling(t);
			const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: diffOf("services/billing/src/charge.ts") });
			t.forge.failNext("postApproval", forgeHttpError(422, "Unprocessable Entity"));
			await t.sendPullRequest("opened", pr);

			const check = await t.approvalsCheck(pr, "Approvals did not finish: 422 Unprocessable Entity");
			expect(check.conclusion).toBe("failure");
		});
	});

	describe("Policy files per Repo", () => {
		it("refuses more than 1,024 Policy files", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			const folders = Array.from({ length: 1024 }, (_, i) => `teams/t${i}`);
			for (const folder of folders) setNestedPolicy(t, folder, { version: 1, mode: "enforce", rules: [] });

			const pr = await open(t, 1, ...folders.map((f) => `${f}/a.ts`));
			const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
			expect(check.output?.summary).toContain("Open Ship found 1,025 Policy files; a Repo may have at most 1,024");
		});

		it("refuses Policy files of more than 8 MiB in all", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			const folders = Array.from({ length: 19 }, (_, i) => `teams/t${i}`);
			const big = `# ${"x".repeat(440 * 1024)}\nversion: 1\nmode: enforce\n`;
			for (const folder of folders) t.forge.setFile(REPO, "main", `${folder}/.open-ship/approvals.yml`, big);

			const pr = await open(t, 1, ...folders.map((f) => `${f}/a.ts`));
			const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
			expect(check.output?.summary).toMatch(/the Policy files of a Repo may be at most 8 MiB/);
		});
	});
});

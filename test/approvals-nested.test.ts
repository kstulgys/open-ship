import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf, rule } from "./harness/approvals.ts";
import { type FakePullRequest, forgeHttpError } from "./harness/fake-forge.ts";
import { classificationMessage, userText } from "./harness/scripted-models.ts";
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

	it("lets the root Policy decide a file when the condition of the Nested Rule is false", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
		setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [{ ...rule("Large billing changes are routine", ["**"], "approves"), if: "pr/files_changed > 5" }] });

		const pr = await open(t, 1, "services/billing/src/charge.ts");
		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(check.output?.summary).toContain("Two people");
		expect(check.output?.summary).not.toContain("Large billing changes are routine");
	});

	it("does not let an advisory-only Rule of a Nested Policy replace a root Rule", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
		t.forge.setClassifier(REPO, "change_risk", {
			version: 1,
			description: "How risky is this change to ship?",
			model: "classifier",
			prompt: "Rate how risky this change is to ship.",
			outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
		});
		setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [{ purpose: "Try the risk rating", paths: ["**"], advisory: ["repo/change_risk"] }] });
		t.classifier.replyWithClassification({ risk: "high" });

		const pr = await open(t, 1, "services/billing/src/charge.ts");
		// An evaluation writes the results comment before the Check: wait for the Check that shows the answer.
		await t.forge.waitFor((f) => f.checks(REPO).some((c) => c.headSha === pr.headSha && c.name === "Open Ship Approvals" && c.output?.summary?.includes("`repo/change_risk`: risk = high") === true));
		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(check.output?.summary).toContain("Two people");
		expect(check.output?.summary).toContain("`repo/change_risk`: risk = high");
	});

	it("counts each Rule of a Nested Policy that matches a file: the Rules of one Policy do not replace each other", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
		setNestedPolicy(t, "services/billing", {
			version: 1,
			mode: "enforce",
			rules: [rule("Billing code is routine", ["src/**"], "approves"), rule("Billing needs a person", ["**"], "comments", 1)],
		});

		const pr = await open(t, 1, "services/billing/src/charge.ts");
		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(check.output?.summary).toContain("Billing code is routine");
		expect(check.output?.summary).toContain("Billing needs a person");
		expect(check.output?.summary).not.toContain("Two people");
	});

	it("reads a renamed file at its old and its new path: each Policy decides the path in its folder", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
		setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [rule("Billing is routine", ["**"], "approves")] });
		const diff = [
			"diff --git a/services/billing/src/charge.ts b/lib/charge.ts",
			"similarity index 90%",
			"rename from services/billing/src/charge.ts",
			"rename to lib/charge.ts",
			"index 1111111..2222222 100644",
			"--- a/services/billing/src/charge.ts",
			"+++ b/lib/charge.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
			"",
		].join("\n");

		const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff });
		await t.sendPullRequest("opened", pr);
		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(check.output?.summary).toContain("Billing is routine");
		expect(check.output?.summary).toContain("Two people");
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

	describe("Classifier calls under a Nested Policy", () => {
		/** A Classifier that rates the risk of a change, and reads it more closely at a greater depth (merge: max). */
		const changeRisk = (prompt = "Rate how risky this change is to ship.") => ({
			version: 1,
			description: "How risky is this change to ship?",
			model: "classifier",
			prompt,
			inputs: { depth: { description: "How closely to read the change", min: 1, max: 5, default: 1, merge: "max" } },
			outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
		});
		/** A Rule that needs two people, and one person when the call answers low or medium. */
		const relaxedBy = (purpose: string, call: string) => ({ ...rule(purpose, ["**"], "comments", 2), override: [{ if: `${call} <= medium`, verdict: { seats: 1 } }] });

		/** Answer each run low, and keep the prompt and the depth that each run got, in order. */
		function answerLow(t: TestInstance): string[] {
			const asked: string[] = [];
			t.classifier.fallback((context) => {
				const text = userText(context);
				asked.push(`${/question \w/.exec(text)?.[0] ?? "change_risk"}, ${/depth: (\d+)/.exec(text)?.[0] ?? "no depth"}`);
				return classificationMessage({ risk: "low" });
			});
			return asked;
		}

		it("does not merge the calls of a root Rule under a Nested Rule that surely applies", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setClassifier(REPO, "change_risk", changeRisk());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [relaxedBy("Code changes", "repo/change_risk(depth=4)")] });
			setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [relaxedBy("Billing changes", "repo/change_risk(depth=2)")] });
			const asked = answerLow(t);

			const pr = await open(t, 1, "services/billing/src/charge.ts");
			const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
			expect(check.output?.summary).toContain("Billing changes");
			expect(check.output?.summary).not.toContain("Code changes");
			expect(asked).toEqual(["change_risk, depth: 2"]);
		});

		it("starts no run: parallel run for a root Rule under a Nested Rule that surely applies", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setClassifier(REPO, "risk_a", changeRisk("Rate the risk (question A)."));
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", run: "parallel", rules: [relaxedBy("Code changes", "repo/risk_a")] });
			setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [rule("Billing is routine", ["**"], "approves")] });
			const asked = answerLow(t);

			const pr = await open(t, 1, "services/billing/src/charge.ts");
			await t.approvalsCheck(pr, "Passed and approved by Open Ship");
			await t.settle();
			expect(asked).toEqual([]);
		});

		it("still merges the calls of a root Rule, and starts its run: parallel run, under a Nested Rule with an if", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setClassifier(REPO, "change_risk", changeRisk());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", run: "parallel", rules: [relaxedBy("Code changes", "repo/change_risk(depth=4)")] });
			setNestedPolicy(t, "services/billing", {
				version: 1,
				mode: "enforce",
				rules: [{ ...rule("Low-risk billing changes are routine", ["**"], "approves"), if: "repo/change_risk(depth=2) = low" }],
			});
			const asked = answerLow(t);

			const pr = await open(t, 1, "services/billing/src/charge.ts");
			const check = await t.approvalsCheck(pr, "Passed and approved by Open Ship");
			expect(check.output?.summary).toContain("Low-risk billing changes are routine");
			expect(asked).toEqual(["change_risk, depth: 4"]);
		});

		it("still starts the run: parallel run of a root Rule under a Nested Rule with an if, when the Nested Rule then applies", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setClassifier(REPO, "risk_a", changeRisk("Rate the risk (question A)."));
			t.forge.setClassifier(REPO, "risk_b", changeRisk("Rate the risk (question B)."));
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", run: "parallel", rules: [relaxedBy("Code changes", "repo/risk_a")] });
			setNestedPolicy(t, "services/billing", {
				version: 1,
				mode: "enforce",
				run: "parallel",
				rules: [{ ...rule("Low-risk billing changes are routine", ["**"], "approves"), if: "repo/risk_b = low" }],
			});
			const asked = answerLow(t);

			const pr = await open(t, 1, "services/billing/src/charge.ts");
			const check = await t.approvalsCheck(pr, "Passed and approved by Open Ship");
			expect(check.output?.summary).not.toContain("Code changes");
			await t.settle();
			expect([...asked].sort()).toEqual(["question A, depth: 1", "question B, depth: 1"]);
		});

		it("still starts the run: parallel run of a root Rule under a Nested Rule with no Verdict", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setClassifier(REPO, "risk_a", changeRisk("Rate the risk (question A)."));
			t.forge.setClassifier(REPO, "risk_b", changeRisk("Rate the risk (question B)."));
			t.forge.setClassifier(REPO, "risk_c", changeRisk("Rate the risk (question C)."));
			// The condition reads repo/risk_b first, so only `run: parallel` asks repo/risk_a when repo/risk_b answers low.
			t.forge.setPolicy(REPO, {
				version: 1,
				mode: "enforce",
				run: "parallel",
				rules: [{ ...rule("Code changes", ["**"], "comments", 2), override: [{ if: "repo/risk_b = high AND repo/risk_a <= medium", verdict: { seats: 1 } }] }],
			});
			setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [{ purpose: "Billing risk notes", paths: ["**"], advisory: ["repo/risk_c"] }] });
			const asked = answerLow(t);

			const pr = await open(t, 1, "services/billing/src/charge.ts");
			const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
			expect(check.output?.summary).toContain("Code changes");
			await t.settle();
			expect([...asked].sort()).toEqual(["question A, depth: 1", "question B, depth: 1", "question C, depth: 1"]);
		});

		it("does not take the Review level of a root Rule under a Nested Rule that surely applies", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setRepoConfig(REPO, { review: { trigger: "once", level: "standard" } });
			/** A Rule that needs two people, and one person when the Review of `call` passes. */
			const relaxedByReview = (purpose: string, call: string) => ({ ...rule(purpose, ["**"], "comments", 2), override: [{ if: `${call} = pass`, verdict: { seats: 1 } }] });
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [relaxedByReview("Code changes", "open-ship/code_review(level=deep)")] });
			setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [relaxedByReview("Billing changes", "open-ship/code_review")] });
			const lenses = t.lens.findingsByLens({});

			const pr = await open(t, 1, "services/billing/src/charge.ts");
			const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
			expect(check.output?.summary).toContain("`open-ship/code_review`: pass");
			expect(check.output?.summary).not.toContain("level=deep");
			expect([...lenses].sort()).toEqual(["correctness", "general", "security"]);
			expect(t.forge.checks(REPO).filter((c) => c.headSha === pr.headSha && c.name === "Open Ship Review")).toHaveLength(1);
		});

		it("still starts the run: parallel run of a root Rule with nested: inherit", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setClassifier(REPO, "risk_a", changeRisk("Rate the risk (question A)."));
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", run: "parallel", rules: [{ ...relaxedBy("Code changes", "repo/risk_a"), nested: "inherit" }] });
			setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [rule("Billing is routine", ["**"], "approves")] });
			const asked = answerLow(t);

			const pr = await open(t, 1, "services/billing/src/charge.ts");
			const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
			expect(check.output?.summary).toContain("Billing is routine");
			expect(check.output?.summary).toContain("Code changes");
			expect(asked).toEqual(["question A, depth: 1"]);
		});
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

	describe("a pull request that changes a Policy above unchanged Nested Policies", () => {
		const HEAD = "head1".padEnd(40, "0");
		const strict = { verdict: { open_ship: "comments", seats: 1 } };
		const usesStrict = { version: 1, mode: "enforce", rules: [{ purpose: "Billing", paths: ["**"], use: ["@strict"] }] };

		/** Open a pull request that changes the root Policy to `root` at its head commit. */
		async function changeRoot(t: TestInstance, root: Record<string, unknown>): Promise<FakePullRequest> {
			const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: diffOf(".open-ship/approvals.yml") });
			t.forge.setPolicy(REPO, root, pr.headSha);
			await t.sendPullRequest("opened", pr);
			return pr;
		}

		/** Write a Nested Policy on the default branch and, unchanged, at the head commit. */
		function setUnchanged(t: TestInstance, folder: string, policy: Record<string, unknown>): void {
			setNestedPolicy(t, folder, policy);
			setNestedPolicy(t, folder, policy, HEAD);
		}

		it("fails when the root Policy removes a local that an unchanged Nested Policy uses, and names that Policy", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Routine", ["**"], "approves")] });
			setUnchanged(t, "services/billing", usesStrict);

			const pr = await changeRoot(t, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			expect(pr.headSha).toBe(HEAD);

			const check = await t.approvalsCheck(pr, "This change breaks a policy file");
			expect(check.conclusion).toBe("failure");
			const [comment] = t.forge.comments(REPO, 1);
			expect(comment!.body).toContain(`In \`${BILLING_POLICY}\`: \`rules[0].use[0]\`: @strict is not a local`);
		});

		it("gives no Policy errors comment when the root Policy keeps the locals that the Nested Policies use", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Routine", ["**"], "approves")] });
			setUnchanged(t, "services/billing", usesStrict);

			const pr = await changeRoot(t, { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Two people", ["**"], "approves", 2)] });
			await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (0/1)");
			expect(t.forge.comments(REPO, 1)).toEqual([]);
		});

		it("does not report an unchanged Nested Policy that uses no local of a Policy above it", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Routine", ["**"], "approves")] });
			setUnchanged(t, "services/search", { version: 1, mode: "enforce", rules: [{ ...rule("Search", ["**"], "approves"), nested: "sideways" }] });

			const pr = await changeRoot(t, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			await t.approvalsCheck(pr, "Waiting on human review from any person who is not an author (0/1)");
			expect(t.forge.comments(REPO, 1)).toEqual([]);
		});

		it("re-checks the unchanged Nested Policies below a changed Nested Policy", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] }, HEAD);
			setNestedPolicy(t, "services", { version: 1, mode: "enforce", locals: { strict }, rules: [] });
			setUnchanged(t, "services/billing", usesStrict);

			const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: diffOf("services/.open-ship/approvals.yml") });
			setNestedPolicy(t, "services", { version: 1, mode: "enforce", rules: [] }, pr.headSha);
			await t.sendPullRequest("opened", pr);

			await t.approvalsCheck(pr, "This change breaks a policy file");
			const [comment] = t.forge.comments(REPO, 1);
			expect(comment!.body).toContain("`services/.open-ship/approvals.yml` in this pull request has 2 errors");
			expect(comment!.body).toContain(`In \`${BILLING_POLICY}\`: \`rules[0].use[0]\`: @strict is not a local`);
		});

		it("names only the changed Policy when it has errors, not the unchanged Nested Policies that use its locals", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Routine", ["**"], "approves")] });
			setUnchanged(t, "services/billing", usesStrict);

			const pr = await changeRoot(t, { version: 1, mode: "enforce", locals: { strict }, rules: "every change" });
			await t.approvalsCheck(pr, "This change breaks a policy file");
			const [comment] = t.forge.comments(REPO, 1);
			expect(comment!.body).toContain("`.open-ship/approvals.yml` in this pull request has 1 error");
			expect(comment!.body).not.toContain(BILLING_POLICY);
		});

		it("lists at most 50 errors in the comment, and says how many more there are", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Routine", ["**"], "approves")] });
			// Each of these Nested Policies has 2 errors without the local.
			for (let i = 0; i < 30; i++) setUnchanged(t, `teams/t${i}`, usesStrict);

			const pr = await changeRoot(t, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			await t.approvalsCheck(pr, "This change breaks a policy file");
			const [comment] = t.forge.comments(REPO, 1);
			expect(comment!.body).toContain("has 60 errors");
			expect(comment!.body.split("\n").filter((l) => l.startsWith("- In "))).toHaveLength(50);
			expect(comment!.body).toContain("- and 10 more errors");
		});

		it("reads each unchanged Nested Policy once, by the file name in the listing of the head commit", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Routine", ["**"], "approves")] });
			for (const ref of ["main", HEAD]) t.forge.setFile(REPO, ref, "services/billing/.open-ship/approvals.yaml", stringify(usesStrict));

			const pr = await changeRoot(t, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			await t.approvalsCheck(pr, "This change breaks a policy file");
			const reads = t.forge.fileReads(REPO, HEAD).filter((p) => p.startsWith("services/billing/"));
			expect(reads).toEqual(["services/billing/.open-ship/approvals.yaml"]);
			expect(t.forge.comments(REPO, 1)[0]!.body).toContain("In `services/billing/.open-ship/approvals.yaml`: `rules[0].use[0]`: @strict is not a local");
		});

		it("names the deleted Policy and the unchanged Nested Policy below it that used its local", async () => {
			const t = (instance = await TestInstance.start());
			const root = { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] };
			t.forge.setPolicy(REPO, root);
			t.forge.setPolicy(REPO, root, HEAD);
			setNestedPolicy(t, "services", { version: 1, mode: "enforce", locals: { strict }, rules: [] });
			setUnchanged(t, "services/billing", usesStrict);

			// The head commit has no Policy in `services`: the pull request deletes it.
			const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: diffOf("services/.open-ship/approvals.yml") });
			await t.sendPullRequest("opened", pr);

			const check = await t.approvalsCheck(pr, "This change breaks a policy file");
			expect(check.conclusion).toBe("failure");
			const [comment] = t.forge.comments(REPO, 1);
			expect(comment!.body).toContain("`services/.open-ship/approvals.yml`");
			expect(comment!.body).toContain(`In \`${BILLING_POLICY}\`: \`rules[0].use[0]\`: @strict is not a local`);
		});

		it("counts the Nested Policies below the changed Policy in the limit of 1,024 Policy files", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			for (let i = 0; i < 1024; i++) setUnchanged(t, `teams/t${i}`, { version: 1, mode: "enforce", rules: [] });

			const pr = await changeRoot(t, { version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
			await t.approvalsCheck(pr, "This change breaks a policy file");
			const [comment] = t.forge.comments(REPO, 1);
			expect(comment!.body).toContain("Open Ship found 1,025 Policy files; a Repo may have at most 1,024");
		});

		it("counts the Nested Policies below the changed Policy in the limit of 8 MiB", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
			const big = `# ${"x".repeat(440 * 1024)}\nversion: 1\nmode: enforce\n`;
			for (let i = 0; i < 19; i++) {
				for (const ref of ["main", HEAD]) t.forge.setFile(REPO, ref, `teams/t${i}/.open-ship/approvals.yml`, big);
			}

			const pr = await changeRoot(t, { version: 1, mode: "enforce", rules: [rule("Two people", ["**"], "approves", 2)] });
			await t.approvalsCheck(pr, "This change breaks a policy file");
			const [comment] = t.forge.comments(REPO, 1);
			expect(comment!.body).toMatch(/the Policy files of a Repo may be at most 8 MiB/);
		});

		it("fails closed when the Forge cannot list every file at the head commit", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Routine", ["**"], "approves")] });
			setUnchanged(t, "services/billing", usesStrict);
			t.forge.refuseListing(REPO, HEAD);

			const pr = await changeRoot(t, { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Routine", ["**"], "approves")] });
			await t.approvalsCheck(pr, "This change breaks a policy file");
			const [comment] = t.forge.comments(REPO, 1);
			expect(comment!.body).toContain("Open Ship cannot list every file at the head commit");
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

		it("keeps the root mode for a change too large to evaluate when its diff cannot be read", async () => {
			const t = (instance = await TestInstance.start());
			observeRootEnforcingBilling(t);
			const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: diffOf("services/billing/src/charge.ts"), changedFiles: 2000 });
			t.forge.failNext("getPullRequestDiff", forgeHttpError(406, "Not Acceptable"));
			// This event starts an Approvals Run and no other read of the diff, so the Run gets the failed read.
			await t.sendPullRequest("ready_for_review", pr);

			const check = await t.approvalsCheck(pr, "(observe mode) Change too large to evaluate");
			expect(check.conclusion).toBe("neutral");
		});

		it("fails when an enforcing Nested Policy that holds a changed file cannot be parsed", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "observe", rules: [rule("Routine", ["**"], "approves")] });
			setNestedPolicy(t, "services/billing", { version: 1, mode: "enforce", rules: [{ purpose: "Billing", paths: ["**"], use: ["@missing"] }] });

			const pr = await open(t, 1, "services/billing/src/charge.ts");
			const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
			expect(check.conclusion).toBe("failure");
		});

		it("fails when an enforcing Nested Policy that holds a changed file reads a Classifier with no definition", async () => {
			const t = (instance = await TestInstance.start());
			t.forge.setPolicy(REPO, { version: 1, mode: "observe", rules: [rule("Routine", ["**"], "approves")] });
			setNestedPolicy(t, "services/billing", {
				version: 1,
				mode: "enforce",
				rules: [{ purpose: "Low risk only", paths: ["**"], if: "repo/change_risk = low", verdict: { open_ship: "approves" } }],
			});

			const pr = await open(t, 1, "services/billing/src/charge.ts");
			const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
			expect(check.conclusion).toBe("failure");
			expect(check.output?.summary).toContain("no Classifier definition");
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

		it("fails an evaluation that did not finish in Enforce mode when Open Ship cannot read the Policies", async () => {
			const t = (instance = await TestInstance.start());
			observeRootEnforcingBilling(t);
			// The docs folder has no Nested Policy: only the failed read makes the result enforce.
			t.forge.failReads("docs/.open-ship/approvals.yml", "GitHub is down");
			const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: diffOf("docs/guide.md") });
			await t.sendPullRequest("opened", pr);

			const check = await t.approvalsCheck(pr, /^Approvals did not finish/);
			expect(check.conclusion).toBe("failure");
		});

		it("gives a Withheld pull request the Withheld result when its diff cannot be read", async () => {
			const t = (instance = await TestInstance.start());
			observeRootEnforcingBilling(t);
			const shared = "shared".padEnd(40, "0");
			const diff = diffOf("services/billing/src/charge.ts");
			t.forge.addPullRequest({ repo: REPO, number: 1, headSha: shared, headRef: "one", diff });
			const second = t.forge.addPullRequest({ repo: REPO, number: 2, headSha: shared, headRef: "two", diff });
			t.forge.failNext("getPullRequestDiff", forgeHttpError(406, "Not Acceptable"));
			// This event starts an Approvals Run and no other read of the diff, so the Run gets the failed read.
			await t.sendPullRequest("ready_for_review", second);

			// Without the diff, the Withheld result is in the root mode, and the Run does not fetch the diff again.
			const check = await t.approvalsCheck(second, "Withheld: another open pull request has the same head commit");
			expect(check.status).toBe("completed");
			expect(t.forge.diffFetches(REPO, 2)).toBe(1);
		});

		it("fails the Run of a pull request that is alone when its diff cannot be read", async () => {
			const t = (instance = await TestInstance.start());
			observeRootEnforcingBilling(t);
			const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: diffOf("services/billing/src/charge.ts") });
			t.forge.failNext("getPullRequestDiff", forgeHttpError(406, "Not Acceptable"));
			await t.sendPullRequest("ready_for_review", pr);

			const check = await t.approvalsCheck(pr, "Approvals did not finish: 406 Not Acceptable");
			expect(check.conclusion).toBe("failure");
		});

		it("holds the Withheld Check of a pull request under the enforcing Nested Policy when GitHub refuses to dismiss the approval", async () => {
			const t = (instance = await TestInstance.start());
			observeRootEnforcingBilling(t);
			const shared = "shared".padEnd(40, "0");
			const diff = diffOf("services/billing/src/charge.ts");
			const first = t.forge.addPullRequest({ repo: REPO, number: 1, headSha: shared, headRef: "one", diff });
			await t.sendPullRequest("opened", first);
			await t.approvalsCheck(first, "Passed and approved by Open Ship");
			t.forge.failNext("dismissReview", forgeHttpError(422, "Can not dismiss a review on this pull request"));
			const second = t.forge.addPullRequest({ repo: REPO, number: 2, headSha: shared, headRef: "two", diff });
			await t.sendPullRequest("opened", second);

			// In Observe mode, the Withheld result would complete the Check.
			const check = await t.approvalsCheck(first, "Open Ship's approval still stands; dismiss it");
			expect(check.status).toBe("in_progress");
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

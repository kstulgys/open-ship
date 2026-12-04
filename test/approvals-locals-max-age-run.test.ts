import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf, rule } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { classificationMessage, userText } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";


const REPO = "acme/app";
const POLICY = ".open-ship/approvals.yml";

/** A diff that changes one function. */
const SUM_DIFF = [
	"diff --git a/src/sum.ts b/src/sum.ts",
	"index 3333333..4444444 100644",
	"--- a/src/sum.ts",
	"+++ b/src/sum.ts",
	"@@ -12,3 +12,4 @@",
	" export function sum(values: number[]): number {",
	"-	return values.reduce((a, b) => a + b, 0);",
	"+	let total = 0;",
	"+	for (const v of values) total += v;",
	"+	return total;",
	" }",
	"",
].join("\n");

/** A Classifier that rates how risky a change is. */
const CHANGE_RISK = {
	version: 1,
	description: "How risky is this change to ship?",
	model: "classifier",
	prompt: "Rate how risky this change is to ship.",
	outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
};

describe("Policy locals and use", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function open(t: TestInstance, number: number, fields: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, ...fields });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	/** The comment that lists the errors of a Policy that a pull request changes. */
	async function policyErrors(t: TestInstance, number: number, policy: Record<string, unknown>): Promise<string> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, diff: diffOf(POLICY) });
		t.forge.setFile(REPO, pr.headSha, POLICY, stringify(policy));
		await t.sendPullRequest("opened", pr);
		await t.forge.waitFor((f) => f.comments(REPO, number).length > 0);
		return t.forge.comments(REPO, number)[0]!.body;
	}

	const strict = { verdict: { open_ship: "comments", seats: [{ count: 1, from: ["@owner"] }] } };

	it("gives a Rule with use the Verdict of the local", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			locals: { strict },
			rules: [{ purpose: "Code", paths: ["src/**"], use: ["@strict"] }, rule("Docs", ["docs/**"], "approves")],
		});
		const pr = await open(t, 1, { diff: diffOf("src/a.ts") });

		await t.approvalsCheck(pr, "Waiting on human review from @owner (0/1)");
		await t.sendReview(pr, { author: "owner", state: "approved" });
		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(check.conclusion).toBe("success");
	});

	it("keeps what the Rule writes itself over what the local holds", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			locals: { strict: { ...strict, paths: ["src/**"] } },
			rules: [{ purpose: "Docs", paths: ["docs/**"], use: ["@strict"] }],
		});

		await t.approvalsCheck(await open(t, 1, { diff: diffOf("docs/a.md") }), "Waiting on human review from @owner (0/1)");
		await t.approvalsCheck(await open(t, 2, { diff: diffOf("src/a.ts") }), "Nothing to check: no rule covers a changed file");
	});

	it("refuses a Rule that uses an unknown local", async () => {
		const t = (instance = await TestInstance.start());
		const body = await policyErrors(t, 1, {
			version: 1,
			mode: "enforce",
			locals: { strict },
			rules: [{ purpose: "Code", paths: ["**"], use: ["@strct"] }],
		});

		expect(body).toMatch(/`rules\[0\]\.use\[0\]`: @strct is not a local \(locals: strict\)/);
	});

	it("refuses an unknown local on the default branch, and the Check says so", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [{ purpose: "Code", paths: ["**"], use: ["@strict"] }] });
		const check = await t.approvalsCheck(await open(t, 1), "The policy file on the default branch cannot be used");

		expect(check.output?.summary).toMatch(/@strict is not a local \(this Policy has no locals\)/);
	});

	const many = <T,>(n: number, item: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => item(i));
	const rows: { name: string; policy: Record<string, unknown>; error: RegExp }[] = [
		{
			name: "513 locals",
			policy: { version: 1, locals: Object.fromEntries(many(513, (i) => [`l${i}`, { verdict: { open_ship: "approves" } }])), rules: [] },
			error: /`locals`: has 513 locals; a Policy may have at most 512/,
		},
		{
			name: "9 names under one use",
			policy: {
				version: 1,
				locals: Object.fromEntries(many(9, (i) => [`l${i}`, {}])),
				rules: [{ purpose: "Code", paths: ["**"], verdict: { open_ship: "approves" }, use: many(9, (i) => `@l${i}`) }],
			},
			error: /`rules\[0\]\.use`: has 9 names; a use may have at most 8/,
		},
		{
			name: "a local with a key that use cannot copy",
			policy: { version: 1, locals: { strict: { ...strict, purpose: "Code" } }, rules: [] },
			error: /`locals\.strict\.purpose`: unknown key/,
		},
		{
			name: "an error inside a local",
			policy: { version: 1, locals: { strict: { verdict: { open_ship: "sometimes" } } }, rules: [] },
			error: /`locals\.strict\.verdict\.open_ship`/,
		},
		{
			name: "two locals in one use that hold the same key",
			policy: {
				version: 1,
				locals: { a: strict, b: strict },
				rules: [{ purpose: "Code", paths: ["**"], use: ["@a", "@b"] }],
			},
			error: /`rules\[0\]\.use`: @a and @b both hold verdict/,
		},
		{
			name: "a use name without @",
			policy: { version: 1, locals: { strict }, rules: [{ purpose: "Code", paths: ["**"], use: ["strict"] }] },
			error: /`rules\[0\]\.use\[0\]`: must be @<name> of a local/,
		},
	];

	for (const [index, row] of rows.entries()) {
		it(`refuses a Policy with ${row.name}`, async () => {
			const t = (instance = await TestInstance.start());
			expect(await policyErrors(t, index + 1, row.policy)).toMatch(row.error);
		});
	}

	it("accepts a Policy with 512 locals and 8 names under one use", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			locals: { strict, ...Object.fromEntries(many(511, (i) => [`l${i}`, {}])) },
			rules: [{ purpose: "Code", paths: ["**"], use: ["@strict", ...many(7, (i) => `@l${i}`)] }],
		});

		await t.approvalsCheck(await open(t, 1), "Waiting on human review from @owner (0/1)");
	});
});

describe("max_age", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const MINUTE = 60_000;
	const notAuthor = [{ count: 1, from: ["humans", "!pr/authors"] }];

	async function start(rules: Record<string, unknown>[]): Promise<TestInstance> {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules });
		return t;
	}

	async function open(t: TestInstance, number: number, fields: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number, ...fields });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	it("stops counting an approval older than max_age, and the Check changes with no new event", async () => {
		const t = await start([{ purpose: "Code", paths: ["**"], verdict: { open_ship: "approves", seats: notAuthor, max_age: "1h" } }]);
		const pr = await open(t, 1);
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		t.clock.advance(59 * MINUTE);
		await t.settle();
		expect((await t.approvalsCheck(pr)).output?.title).toBe("Passed and approved by Open Ship");

		t.clock.advance(2 * MINUTE);
		const check = await t.approvalsCheck(pr, "Results are older than the policy allows");
		expect(check.conclusion).toBe("failure");
		expect(check.output?.summary).toContain("@maintainer");
		await t.forge.waitFor((f) => f.approvals(REPO, 1).every((a) => a.state === "dismissed"));

		// A new approval counts again.
		await t.sendReview(pr, { author: "reviewer", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");
	});

	it("wakes an evaluation that sleeps across a restart at the end of its max_age", async () => {
		const t = await start([{ purpose: "Code", paths: ["**"], verdict: { open_ship: "approves", seats: notAuthor, max_age: "1m" } }]);
		const pr = await open(t, 1);
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		await t.restart();
		t.clock.advance(2 * MINUTE);

		const check = await t.approvalsCheck(pr, "Results are older than the policy allows");
		expect(check.conclusion).toBe("failure");
	});

	it("takes the shortest max_age of the Rules that apply", async () => {
		const t = await start([
			{ purpose: "Code", paths: ["src/**"], verdict: { open_ship: "approves", seats: notAuthor, max_age: "1d" } },
			{ purpose: "Docs", paths: ["docs/**"], verdict: { open_ship: "approves", seats: notAuthor, max_age: "1h" } },
		]);
		const pr = await open(t, 1, { diff: diffOf("src/a.ts", "docs/a.md") });
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		t.clock.advance(61 * MINUTE);
		await t.approvalsCheck(pr, "Results are older than the policy allows");
	});

	it("takes the max_age of the override that is chosen", async () => {
		const t = await start([
			{
				purpose: "Code",
				paths: ["**"],
				verdict: { open_ship: "approves", seats: notAuthor },
				override: [{ if: "pr/files_changed >= 1", verdict: { max_age: "1h" } }],
			},
		]);
		const pr = await open(t, 1);
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		t.clock.advance(61 * MINUTE);
		await t.approvalsCheck(pr, "Results are older than the policy allows");
	});

	it("stops counting a Classifier answer older than max_age, and a rerun counts again", async () => {
		const t = await start([
			{
				purpose: "Code",
				paths: ["**"],
				verdict: { open_ship: "comments", seats: 1, max_age: "1h" },
				override: [{ if: "repo/change_risk = low", verdict: { open_ship: "approves" } }],
			},
		]);
		t.forge.setClassifier(REPO, "change_risk", CHANGE_RISK);
		t.classifier.fallback(() => classificationMessage({ risk: "low" }));
		const pr = await open(t, 1);
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		t.clock.advance(61 * MINUTE);
		const check = await t.approvalsCheck(pr, "Results are older than the policy allows");
		expect(check.output?.summary).toContain("the answer of `repo/change_risk`");
		expect(t.classifier.calls).toBe(1);

		await t.sendComment(pr, "@open-ship approvals rerun");
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");
		expect(t.classifier.calls).toBe(2);
	});

	it("stops counting a Review answer of open-ship/code_review older than max_age", async () => {
		const t = await start([
			{
				purpose: "Code",
				paths: ["**"],
				verdict: { open_ship: "comments", seats: 1, max_age: "1h" },
				override: [{ if: "open-ship/code_review = pass", verdict: { open_ship: "approves" } }],
			},
		]);
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const pr = await open(t, 1);
		await t.reviewCompleted(pr);
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		t.clock.advance(61 * MINUTE);
		const check = await t.approvalsCheck(pr, "Results are older than the policy allows");
		expect(check.output?.summary).toContain("the answer of `open-ship/code_review`");
	});

	it("stops counting an open-ship/diff answer older than max_age", async () => {
		const t = await start([
			{
				purpose: "Code",
				paths: ["**"],
				verdict: { open_ship: "comments", seats: 1, max_age: "1h" },
				override: [{ if: "open-ship/diff = same_intent", verdict: { open_ship: "approves" } }],
			},
		]);
		const pr = await open(t, 1, { diff: SUM_DIFF });
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		t.classifier.replyWithClassification({ diff: "same_intent" });
		const renamed = t.forge.push(pr, { headSha: "renamed1".padEnd(40, "0"), diff: SUM_DIFF.replaceAll("total", "count") });
		await t.sendPullRequest("synchronize", renamed);
		await t.approvalsCheck(renamed, "Passed and approved by Open Ship");

		t.clock.advance(61 * MINUTE);
		const check = await t.approvalsCheck(renamed, "Results are older than the policy allows");
		expect(check.output?.summary).toContain("the answer of `open-ship/diff`");
	});

	for (const [index, value] of ["30s", "84d", "1h30m", "2w", "60"].entries()) {
		it(`refuses max_age: ${value}`, async () => {
			const t = (instance = await TestInstance.start());
			const pr = t.forge.addPullRequest({ repo: REPO, number: index + 1, diff: diffOf(POLICY) });
			t.forge.setFile(REPO, pr.headSha, POLICY, stringify({ version: 1, rules: [rule("All", ["**"], "approves")].map((r) => ({ ...r, verdict: { open_ship: "approves", max_age: value } })) }));
			await t.sendPullRequest("opened", pr);
			await t.forge.waitFor((f) => f.comments(REPO, index + 1).length > 0);

			expect(t.forge.comments(REPO, index + 1)[0]!.body).toMatch(/`rules\[0\]\.verdict\.max_age`: must be a whole number and one unit \(s, m, h or d\), from 1m to 83d/);
		});
	}
});

describe("run: sequential or parallel", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const classifier = (prompt: string) => ({ ...CHANGE_RISK, prompt });
	const relaxOn = (name: string) => ({ if: `repo/${name} = low`, verdict: { open_ship: "approves" } });

	/**
	 * Start an Instance whose scripted Classifier answers high after a wait: until a second run is in progress, or
	 * 500 ms. Returns the most runs that were in progress at one time, and which Classifiers ran, in order.
	 */
	async function start(policy: Record<string, unknown>) {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, policy);
		t.forge.setClassifier(REPO, "risk_a", classifier("Rate the risk (question A)."));
		t.forge.setClassifier(REPO, "risk_b", classifier("Rate the risk (question B)."));
		const seen = { inProgress: 0, most: 0, order: [] as string[] };
		let second: () => void = () => {};
		const twoRun = new Promise<void>((resolve) => {
			second = resolve;
		});
		t.classifier.fallback(async (context) => {
			seen.order.push(userText(context).includes("question A") ? "risk_a" : "risk_b");
			seen.inProgress++;
			seen.most = Math.max(seen.most, seen.inProgress);
			if (seen.inProgress === 2) second();
			await Promise.race([twoRun, new Promise((resolve) => setTimeout(resolve, 500))]);
			seen.inProgress--;
			return classificationMessage({ risk: "high" });
		});
		return { t, seen };
	}

	it("runs the Classifiers of one evaluation at the same time with run: parallel", async () => {
		const { t, seen } = await start({
			version: 1,
			mode: "enforce",
			run: "parallel",
			rules: [{ purpose: "Code", paths: ["**"], verdict: { open_ship: "comments", seats: 1 }, override: [relaxOn("risk_a"), relaxOn("risk_b")] }],
		});
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", pr);

		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(seen.most).toBe(2);
		expect(t.classifier.calls).toBe(2);
	});

	it("runs them one after another with run: sequential, the default", async () => {
		const rules = ["risk_a", "risk_b"].map((name) => ({
			purpose: `Code (${name})`,
			paths: ["**"],
			verdict: { open_ship: "comments", seats: 1 },
			override: [relaxOn(name)],
		}));
		for (const [number, run] of [[1, undefined], [2, "sequential"]] as const) {
			const { t, seen } = await start({ version: 1, mode: "enforce", ...(run && { run }), rules });
			const pr = t.forge.addPullRequest({ repo: REPO, number });
			await t.sendPullRequest("opened", pr);

			await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
			expect(seen.most).toBe(1);
			expect(seen.order).toEqual(["risk_a", "risk_b"]);
			await instance?.close();
			instance = undefined;
		}
	});

	it("runs open-ship/diff at once with run: sequential, while a custom Classifier still runs", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 2 },
					reuse: { seats: "open-ship/diff <= same_intent" },
					override: [relaxOn("risk_a")],
				},
			],
		});
		t.forge.setClassifier(REPO, "risk_a", classifier("Rate the risk (question A)."));
		let releaseRisk: () => void = () => {};
		const riskHeld = new Promise<void>((resolve) => {
			releaseRisk = resolve;
		});
		let riskRuns = 0;
		let diffAsked = false;
		t.classifier.fallback(async (context) => {
			if (userText(context).includes("Compare two diffs")) {
				diffAsked = true;
				return classificationMessage({ diff: "same_intent" });
			}
			// The second run of risk_a, on the pushed commit, holds until the test lets it answer.
			if (++riskRuns > 1) await riskHeld;
			return classificationMessage({ risk: "high" });
		});
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: SUM_DIFF });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");

		const renamed = t.forge.push(pr, { headSha: "renamed1".padEnd(40, "0"), diff: SUM_DIFF.replaceAll("total", "count") });
		await t.sendPullRequest("synchronize", renamed);
		try {
			await t.forge.waitFor(() => diffAsked);
		} finally {
			releaseRisk();
		}
		await t.approvalsCheck(renamed, "Waiting on human review from any person (1/2)");
	});

	it("refuses another run value", async () => {
		const t = (instance = await TestInstance.start());
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1, diff: diffOf(POLICY) });
		t.forge.setFile(REPO, pr.headSha, POLICY, stringify({ version: 1, run: "fast", rules: [rule("All", ["**"], "approves")] }));
		await t.sendPullRequest("opened", pr);
		await t.forge.waitFor((f) => f.comments(REPO, 1).length > 0);

		expect(t.forge.comments(REPO, 1)[0]!.body).toMatch(/`run`/);
	});
});

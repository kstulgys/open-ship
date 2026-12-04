import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { classificationMessage, userText } from "./harness/scripted-models.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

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

describe.each(RUNTIMES)("Classifier inputs (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(policy: Record<string, unknown>, classifiers: Record<string, Record<string, unknown>>): Promise<TestInstance> {
		const t = (instance = await startOn());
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

	it("cannot use a Policy whose call gives an input the Classifier does not declare, or a value outside the input's set", async () => {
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
							{ if: "repo/change_risk(speed=2) <= medium", verdict: { seats: 1 } },
							{ if: "repo/change_risk(depth=9) <= medium", verdict: { seats: 1 } },
							{ if: "repo/scope_check(area=billing) = yes", verdict: { seats: 1 } },
						],
					},
				],
			},
			{
				change_risk: changeRisk("max"),
				scope_check: {
					version: 1,
					description: "Does the change stay inside one area?",
					model: "classifier",
					prompt: "Say yes when the change stays inside the area.",
					inputs: { area: { values: ["web", "api"], default: "web" } },
					outputs: { inside: { type: "criteria", values: ["yes", "no"] } },
				},
			},
		);
		const pr = await open(t, 3);

		const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");

		expect(check.output?.summary).toContain("repo/change_risk has no input speed (inputs: depth)");
		expect(check.output?.summary).toContain("the input depth of repo/change_risk is a whole number from 1 to 5, not 9");
		expect(check.output?.summary).toContain("billing is not a value of the input area of repo/scope_check (values: web, api)");
		expect(t.classifier.calls).toBe(0);
	});

	it("lists the errors of the inputs of a Classifier definition that a pull request changes", async () => {
		const t = await start(twoDepths(2, 4), { change_risk: changeRisk("max") });
		const def = ".open-ship/classifiers/change_risk/def.yml";
		const pr = t.forge.addPullRequest({ repo: REPO, number: 4, diff: diffOf(def) });
		t.forge.setFile(
			REPO,
			pr.headSha,
			def,
			stringify({
				...changeRisk(),
				inputs: {
					depth: { min: 1, max: 5, default: 7, merge: "max" },
					rigor: { values: ["quick", "thorough"], default: "quick", merge: "max" },
					area: { values: ["web"] },
				},
			}),
		);
		await t.sendPullRequest("opened", pr);

		await t.approvalsCheck(pr, "This change breaks a policy file");
		const [comment] = t.forge.comments(REPO, 4);
		for (const key of ["inputs.depth.default", "inputs.rigor.merge", "inputs.area.default"]) expect(comment!.body).toContain(`\`${key}\``);
		expect(comment!.body).toMatch(/3 errors/);
	});

	it("cannot use a Policy that asks for more than 32 Classifier runs, and counts merged calls as one run", async () => {
		/** One Rule per 11 depths, each depth in its own override. */
		const manyDepths = (rules: number) => ({
			version: 1,
			mode: "enforce",
			rules: Array.from({ length: rules }, (_, r) => ({
				purpose: `Rule ${r}`,
				paths: ["**"],
				verdict: { open_ship: "comments", seats: 2 },
				override: Array.from({ length: 11 }, (_, o) => ({ if: `repo/change_risk(depth=${r * 11 + o + 1}) <= medium`, verdict: { seats: 1 } })),
			})),
		});
		const wide = (merge?: string) => ({ ...changeRisk(), inputs: { depth: { min: 1, max: 40, default: 1, ...(merge && { merge }) } } });

		const t = await start(manyDepths(3), { change_risk: wide() });
		const pr = await open(t, 5);
		const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
		expect(check.output?.summary).toContain("asks for 33 Classifier runs; a Policy may ask for at most 32");

		t.forge.setClassifier(REPO, "change_risk", wide("max"));
		t.classifier.fallback(() => classificationMessage({ risk: "low" }));
		const pushed = t.forge.push(pr, { headSha: "second5".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);
		await t.approvalsCheck(pushed, "Passed with no approval from Open Ship");
		expect(t.classifier.calls).toBe(1);
	});

	it("starts a Deep Review for open-ship/code_review(level=deep) when the Repo config level is Standard", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, { review: { trigger: "once", level: "standard" } });
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 2 },
					override: [{ if: "open-ship/code_review(level=deep) = pass", verdict: { seats: 1 } }],
				},
			],
		});
		const lenses = t.lens.findingsByLens({});
		const pr = await open(t, 6);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(lenses).toEqual(expect.arrayContaining(["performance", "concurrency", "tests"]));
		expect(check.output?.summary).toContain("`open-ship/code_review(level=deep)`: pass");
		const reviewChecks = t.forge.checks(REPO).filter((c) => c.headSha === pr.headSha && c.name === "Open Ship Review");
		expect(reviewChecks).toHaveLength(1);
		expect(reviewChecks[0]).toMatchObject({ status: "completed", output: { title: "No findings" } });
	});

	it("replaces a Standard Review of the head commit with a Deep one when the Policy starts to ask for Deep", async () => {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, { review: { trigger: "once", level: "standard" } });
		const relaxOn = (call: string) => ({
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: "comments", seats: 2 }, override: [{ if: `${call} = pass`, verdict: { seats: 1 } }] }],
		});
		t.forge.setPolicy(REPO, relaxOn("open-ship/code_review"));
		const lenses = t.lens.findingsByLens({});
		const pr = await open(t, 7);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect([...lenses].sort()).toEqual(["correctness", "general", "security"]);

		t.forge.setPolicy(REPO, relaxOn("open-ship/code_review(level=deep)"));
		await t.sendComment(pr, "@open-ship approvals rerun");

		await t.forge.waitFor((f) =>
			f.checks(REPO).some((c) => c.name === "Open Ship Approvals" && c.output?.summary?.includes("`open-ship/code_review(level=deep)`: pass") === true),
		);
		expect(lenses).toEqual(expect.arrayContaining(["performance", "concurrency", "tests"]));
		expect(t.forge.checks(REPO).filter((c) => c.headSha === pr.headSha && c.name === "Open Ship Review")).toHaveLength(1);
	});

	it("cannot use a Policy that asks open-ship/code_review for a level that does not exist", async () => {
		const t = await start(
			{
				version: 1,
				mode: "enforce",
				rules: [
					{
						purpose: "Code changes",
						paths: ["**"],
						verdict: { open_ship: "comments", seats: 2 },
						override: [{ if: "open-ship/code_review(level=ultra) = pass", verdict: { seats: 1 } }],
					},
				],
			},
			{},
		);
		const pr = await open(t, 8);

		const check = await t.approvalsCheck(pr, "The policy file on the default branch cannot be used");
		expect(check.output?.summary).toContain("the level of open-ship/code_review is one of quick, standard, deep, not ultra");
	});
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { DEFAULT_POLICY_NOTE } from "../src/approvals/evaluate.ts";
import { diffOf, rule } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ConfigObject, TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";

/** The Policy that the Control plane writes for Approvals "On": Open Ship approves when the Review leaves no Important Finding open. */
function controlPlanePolicy(mode: "enforce" | "observe"): ConfigObject {
	return {
		version: 1,
		mode,
		rules: [
			{
				purpose: "Open Ship approves a pull request when its Review leaves no Important Finding open",
				paths: ["**"],
				verdict: { open_ship: "approves", seats: 0 },
				override: [{ if: "open-ship/code_review != pass", verdict: { open_ship: "comments" } }],
			},
		],
	};
}

describe.each(RUNTIMES)("Default Policy (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** An Instance with a Default Policy and a Default Repo config that reviews each new pull request. */
	async function start(policy: ConfigObject = controlPlanePolicy("enforce"), edit?: (c: ConfigObject) => void): Promise<TestInstance> {
		instance = await startOn({
			config: (c) => {
				c.repo_defaults = { review: { trigger: "once" } };
				c.default_policy = policy;
				edit?.(c);
			},
		});
		return instance;
	}

	async function open(t: TestInstance, number: number): Promise<FakePullRequest> {
		const pr = t.forge.addPullRequest({ repo: REPO, number });
		await t.sendPullRequest("opened", pr);
		return pr;
	}

	it("approves a pull request in a Repo with no Policy file when its Review leaves no Important Finding open", async () => {
		const t = await start();
		const pr = await open(t, 1);

		const check = await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		expect(check.conclusion).toBe("success");
		expect(t.forge.approvals(REPO, 1)).toMatchObject([{ state: "approved", commitId: pr.headSha }]);
	});
	it("gives no approval when the Review leaves an Important Finding open", async () => {
		const t = await start();
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so an empty list sums to 1." }]);
		const pr = await open(t, 2);

		const check = await t.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(check.output?.summary).toContain("`open-ship/code_review`: fail");
		expect(t.forge.approvals(REPO, 2)).toEqual([]);
	});

	it("never approves in Observe mode", async () => {
		const t = await start(controlPlanePolicy("observe"));
		const pr = await open(t, 3);

		const check = await t.approvalsCheck(pr, "(observe mode) Passed and approved by Open Ship");

		expect(check.conclusion).toBe("neutral");
		expect(t.forge.approvals(REPO, 3)).toEqual([]);
	});

	it("says in the Check and in the results comment that the Policy comes from the Instance config", async () => {
		const t = await start();
		const pr = await open(t, 4);

		const check = await t.approvalsCheck(pr, "Passed and approved by Open Ship");
		const comment = t.forge.comments(REPO, 4).find((c) => c.body.startsWith("**Open Ship Approvals**"));

		expect(check.output?.summary).toContain(DEFAULT_POLICY_NOTE);
		expect(comment?.body).toContain(DEFAULT_POLICY_NOTE);
	});

	it("names both file names of a root Policy file in the note of the Check", async () => {
		const t = await start();
		const pr = await open(t, 4);

		const check = await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		expect(check.output?.summary).toContain("no `.open-ship/approvals.yml` and no `.open-ship/approvals.yaml` on its default branch");
	});

	it("says that the Policy comes from the Instance config on a change too large to evaluate", async () => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: REPO, number: 9, changedFiles: 2000 });
		await t.sendPullRequest("opened", pr);

		const check = await t.approvalsCheck(pr, "Change too large to evaluate");

		expect(check.conclusion).toBe("failure");
		expect(check.output?.summary).toContain(DEFAULT_POLICY_NOTE);
	});

	it("stamps a merge group in a Repo with no Policy file", async () => {
		const t = await start();
		const first = await open(t, 10);
		const second = await open(t, 11);
		await t.approvalsCheck(first, "Passed and approved by Open Ship");
		await t.approvalsCheck(second, "Passed and approved by Open Ship");
		const group = t.forge.addMergeGroup([first, second]);

		await t.sendMergeGroup(group);
		const stamp = await t.mergeQueueStamp(group);

		expect(stamp).toMatchObject({ status: "completed", conclusion: "success", output: { title: "Stamped for merge queue" } });
	});

	it("withholds two pull requests with one head commit in a Repo with no Policy file", async () => {
		const t = await start();
		const shared = "shared".padEnd(40, "0");
		const first = t.forge.addPullRequest({ repo: REPO, number: 12, headSha: shared, headRef: "one" });
		await t.sendPullRequest("opened", first);
		await t.approvalsCheck(first, "Passed and approved by Open Ship");
		const second = t.forge.addPullRequest({ repo: REPO, number: 13, headSha: shared, headRef: "two" });
		await t.sendPullRequest("opened", second);

		const withheld = "Withheld: another open pull request has the same head commit";
		await Promise.all([t.approvalsCheck(first, withheld), t.approvalsCheck(second, withheld)]);
		expect(t.forge.approvals(REPO, 13)).toEqual([]);
	});

	it("follows only the root Policy file of a Repo that has one", async () => {
		const t = await start();
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [{ purpose: "Two people approve", paths: ["**"], verdict: { open_ship: "comments", seats: 2 } }] });
		const pr = await open(t, 5);

		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");

		expect(check.output?.summary).toContain("Two people approve");
		expect(check.output?.summary).not.toContain(DEFAULT_POLICY_NOTE);
		expect(t.forge.approvals(REPO, 5)).toEqual([]);
	});

	it("applies a Nested Policy below the Default Policy, as below a root Policy file", async () => {
		const t = await start();
		t.forge.setFile(REPO, "main", "services/billing/.open-ship/approvals.yml", stringify({ version: 1, mode: "enforce", rules: [{ purpose: "Billing needs a person", paths: ["**"], verdict: { open_ship: "comments", seats: 2 } }] }));
		const billing = t.forge.addPullRequest({ repo: REPO, number: 6, diff: diffOf("services/billing/charge.ts") });
		await t.sendPullRequest("opened", billing);

		const check = await t.approvalsCheck(billing, "Waiting on human review from any person (1/2)");

		expect(check.output?.summary).toContain("Billing needs a person");
		expect(t.forge.approvals(REPO, 6)).toEqual([]);
	});

	it("starts the Review it needs on a push in a Repo on the Default Repo config", async () => {
		const t = await start();
		const pr = await open(t, 7);
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		const pushed = t.forge.push(pr, { headSha: "second7".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);

		await t.approvalsCheck(pushed, "Passed and approved by Open Ship");
		expect(t.forge.checks(REPO).filter((c) => c.headSha === pushed.headSha && c.name === "Open Ship Review")).toHaveLength(1);
		expect(t.forge.approvals(REPO, 7).filter((a) => a.state === "approved")).toMatchObject([{ commitId: pushed.headSha }]);
	});

	it("evaluates each open pull request with the Default Policy when a push deletes the root Policy file", async () => {
		const t = await start();
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", rules: [{ purpose: "Two people approve", paths: ["**"], verdict: { open_ship: "comments", seats: 2 } }] });
		const pr = await open(t, 8);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");

		await t.sendFilePush(t.forge.pushFiles(REPO, "main", { ".open-ship/approvals.yml": undefined }));

		const check = await t.approvalsCheck(pr, "Passed and approved by Open Ship");
		expect(check.output?.summary).toContain(DEFAULT_POLICY_NOTE);
		expect(t.forge.approvals(REPO, 8)).toMatchObject([{ state: "approved", commitId: pr.headSha }]);
	});

	it("stops boot and check-config on a Default Policy that breaks the Policy rules, with each error", async () => {
		const broken = { version: 2, mode: "strict", rules: [{ purpose: "Everything", paths: ["**"], verdict: { open_ship: "merges" } }] };
		const error = await start(broken).catch((e: unknown) => e as Error);
		instance = undefined;
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("default_policy: `version`: must be 1");
		expect((error as Error).message).toContain("default_policy: `mode`");
		expect((error as Error).message).toContain("default_policy: `rules[0].verdict.open_ship`");

		instance = await startOn({ boot: false, config: (c) => (c.default_policy = broken) });
		await expect(instance.checkConfig()).rejects.toThrow("default_policy: `version`: must be 1");
		await expect(startOn({ config: (c) => (c.default_policy = ["approves"]) })).rejects.toThrow("default_policy: must be a mapping");
	});

	it("check-config says whether a Default Policy is set, and its mode", async () => {
		instance = await startOn({ boot: false, config: (c) => (c.default_policy = controlPlanePolicy("observe")) });
		const set = await instance.checkConfigOutput({ skipSandbox: true });
		expect(set.stdout).toContain("Default Policy (default_policy): set, mode observe. Each Repo with no .open-ship/approvals.yml and no .open-ship/approvals.yaml gets it.");
		await instance.close();

		instance = await startOn({ boot: false });
		const unset = await instance.checkConfigOutput({ skipSandbox: true });
		expect(unset.stdout).toContain("Default Policy (default_policy): not set. A Repo with no .open-ship/approvals.yml and no .open-ship/approvals.yaml gets no Approvals Check.");
	});

	describe("Changed Policy files and the locals of the Default Policy", () => {
		const strict = { verdict: { open_ship: "comments", seats: 1 } };
		const withStrict: ConfigObject = { version: 1, mode: "enforce", locals: { strict }, rules: [rule("Routine", ["**"], "approves")] };
		const usesStrict = { version: 1, mode: "enforce", rules: [{ purpose: "Billing", paths: ["**"], use: ["@strict"] }] };
		const POLICY_CHECK_MARKER = "<!-- open-ship-policy-check -->";

		function setNestedPolicy(t: TestInstance, folder: string, policy: Record<string, unknown>, ref: string): void {
			t.forge.setFile(REPO, ref, `${folder}/.open-ship/approvals.yml`, stringify(policy));
		}

		/** The Policy errors comment of a pull request, when Open Ship wrote one. */
		function policyComment(t: TestInstance, number: number): string | undefined {
			return t.forge.comments(REPO, number).find((c) => c.body.includes(POLICY_CHECK_MARKER))?.body;
		}

		it("checks a changed Nested Policy with the locals of the Default Policy", async () => {
			const t = await start(withStrict);
			const pr = t.forge.addPullRequest({ repo: REPO, number: 20, diff: diffOf("services/billing/.open-ship/approvals.yml") });
			setNestedPolicy(t, "services/billing", usesStrict, pr.headSha);
			await t.sendPullRequest("opened", pr);

			const check = await t.approvalsCheck(pr);

			expect(check.output?.title).not.toBe("This change breaks a policy file");
			expect(policyComment(t, 20)).toBeUndefined();
		});

		it("checks an unchanged Nested Policy with the locals of the Default Policy when a pull request deletes the root Policy file", async () => {
			const t = await start(withStrict);
			t.forge.setPolicy(REPO, withStrict);
			setNestedPolicy(t, "services/billing", usesStrict, "main");
			const pr = t.forge.addPullRequest({ repo: REPO, number: 21, diff: diffOf(".open-ship/approvals.yml") });
			setNestedPolicy(t, "services/billing", usesStrict, pr.headSha);
			await t.sendPullRequest("opened", pr);

			const check = await t.approvalsCheck(pr);

			expect(check.output?.title).not.toBe("This change breaks a policy file");
			expect(policyComment(t, 21)).toBeUndefined();
		});

		it("checks a changed Nested Policy with the locals of the Default Policy when the same pull request deletes the root Policy file", async () => {
			const t = await start(withStrict);
			t.forge.setPolicy(REPO, withStrict);
			const pr = t.forge.addPullRequest({ repo: REPO, number: 22, diff: diffOf(".open-ship/approvals.yml", "services/billing/.open-ship/approvals.yml") });
			setNestedPolicy(t, "services/billing", usesStrict, pr.headSha);
			await t.sendPullRequest("opened", pr);

			const check = await t.approvalsCheck(pr);

			expect(check.output?.title).not.toBe("This change breaks a policy file");
			expect(policyComment(t, 22)).toBeUndefined();
		});

		it("still reports a Nested Policy that uses a local that neither the Default Policy nor a Policy above it gives", async () => {
			const t = await start();
			const pr = t.forge.addPullRequest({ repo: REPO, number: 23, diff: diffOf("services/billing/.open-ship/approvals.yml") });
			setNestedPolicy(t, "services/billing", usesStrict, pr.headSha);
			await t.sendPullRequest("opened", pr);

			await t.approvalsCheck(pr, "This change breaks a policy file");
			expect(policyComment(t, 23)).toContain("@strict is not a local");
		});
	});
});

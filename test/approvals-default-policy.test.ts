import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { diffOf } from "./harness/approvals.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";

/** What the Check summary and the results comment say when the Policy is the Default Policy. */
const DEFAULT_POLICY_NOTE = "The Policy comes from `default_policy` in the Instance config, because this Repo has no `.open-ship/approvals.yml` on its default branch.";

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

describe("Default Policy", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** An Instance with a Default Policy and a Default Repo config that reviews each new pull request. */
	async function start(policy: ConfigObject = controlPlanePolicy("enforce"), edit?: (c: ConfigObject) => void): Promise<TestInstance> {
		instance = await TestInstance.start({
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

		instance = await TestInstance.start({ boot: false, config: (c) => (c.default_policy = broken) });
		await expect(instance.checkConfig()).rejects.toThrow("default_policy: `version`: must be 1");
		await expect(TestInstance.start({ config: (c) => (c.default_policy = ["approves"]) })).rejects.toThrow("default_policy: must be a mapping");
	});

	it("check-config says whether a Default Policy is set, and its mode", async () => {
		instance = await TestInstance.start({ boot: false, config: (c) => (c.default_policy = controlPlanePolicy("observe")) });
		const set = await instance.checkConfigOutput({ skipSandbox: true });
		expect(set.stdout).toContain("Default Policy (default_policy): set, mode observe. Each Repo with no .open-ship/approvals.yml gets it.");
		await instance.close();

		instance = await TestInstance.start({ boot: false });
		const unset = await instance.checkConfigOutput({ skipSandbox: true });
		expect(unset.stdout).toContain("Default Policy (default_policy): not set. A Repo with no .open-ship/approvals.yml gets no Approvals Check.");
	});
});

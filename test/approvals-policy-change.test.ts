import { readFile, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { rule } from "./harness/approvals.ts";
import { POLICY_PATH } from "./harness/fake-forge.ts";
import { classificationMessage, userText } from "./harness/scripted-models.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";
import { pushPayload } from "./harness/webhooks.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const PENDING = "Policy changed: not evaluated yet";
const OBSERVED = "(observe mode) Waiting on human review from any person (1/2)";
const ENFORCED = "Waiting on human review from any person (1/2)";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Two people approve each change; the opener fills one Seat. */
function policy(mode: "observe" | "enforce"): Record<string, unknown> {
	return { version: 1, mode, rules: [rule("Code changes", ["**"], "comments", 2)] };
}

describe.each(RUNTIMES)("A Policy change on the default branch (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("moves an open pull request from Observe mode to Enforce mode with no push to the pull request", async () => {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, policy("observe"));
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", pr);
		const observed = await t.approvalsCheck(pr, "(observe mode) Waiting on human review from any person (1/2)");
		expect(observed.conclusion).toBe("neutral");

		const push = t.forge.pushFiles(REPO, "main", { [POLICY_PATH]: stringify(policy("enforce")) });
		const held = t.forge.holdNext("updateCheck");
		const sent = t.sendFilePush(push);
		await held.reached;
		const pending = await t.approvalsCheck(pr);
		expect(pending.output?.title).toBe(PENDING);
		expect(pending.status).toBe("in_progress");
		held.release();
		await sent;

		const enforced = await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		expect(enforced.status).toBe("in_progress");
		expect(t.forge.checks(REPO).filter((c) => c.name === "Open Ship Approvals")).toHaveLength(1);
	});

	/** An Instance with an Observe mode Policy and one open pull request whose Check that Policy wrote. */
	async function observed() {
		const t = (instance = await startOn());
		t.forge.setPolicy(REPO, policy("observe"));
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, OBSERVED);
		return { t, pr };
	}

	it("sets the Check to wait only after an Approvals Run of the pull request that is under way ends", async () => {
		const { t, pr } = await observed();
		// An Approvals Run of the old Policy holds while it writes its result.
		const held = t.forge.holdNext("updateCheck");
		await t.sendReview(pr, { author: "reviewer", state: "commented" });
		await held.reached;

		t.forge.setPolicy(REPO, policy("enforce"));
		await t.sendFilePush(t.forge.pushFiles(REPO, "main", { [POLICY_PATH]: stringify(policy("enforce")) }));
		await pause(200);
		expect((await t.approvalsCheck(pr)).output?.title).toBe(OBSERVED);

		held.release();
		// The waiting Check comes after the old result, so the old result does not stay on the Check.
		await t.approvalsCheck(pr, ENFORCED);
	});

	it("starts no Run for a push that changes no Policy file or Classifier definition, or a push to another branch", async () => {
		const { t, pr } = await observed();
		// The Enforce mode Policy is on the default branch, but no push that the Instance reads changed it.
		t.forge.setPolicy(REPO, policy("enforce"));
		await t.sendFilePush(t.forge.pushFiles(REPO, "main", { "README.md": "New text\n" }));
		await t.sendFilePush(t.forge.pushFiles(REPO, "feature-9", { [POLICY_PATH]: stringify(policy("enforce")) }));
		await t.settle();
		await pause(200);

		expect((await t.approvalsCheck(pr)).output?.title).toBe(OBSERVED);
	});

	it("starts a Run for a Nested Policy and for a Classifier definition", async () => {
		const { t, pr } = await observed();
		t.forge.setPolicy(REPO, policy("enforce"));
		await t.sendFilePush(t.forge.pushFiles(REPO, "main", { "services/billing/.open-ship/approvals.yml": stringify(policy("enforce")) }));
		await t.approvalsCheck(pr, ENFORCED);

		t.forge.setPolicy(REPO, policy("observe"));
		await t.sendFilePush(t.forge.pushFiles(REPO, "main", { ".open-ship/classifiers/risk/prompt.md": "Rate the risk.\n" }));
		await t.approvalsCheck(pr, OBSERVED);
	});

	it("starts a Run for a push whose delivery cannot list every changed file", async () => {
		const { t, pr } = await observed();
		t.forge.setPolicy(REPO, policy("enforce"));
		// GitHub lists at most 2,048 commits in one delivery; a longer push can change a Policy in a commit it leaves out.
		const commits = Array.from({ length: 2048 }, (_, i) => ({ id: `c${i}`.padEnd(40, "0"), added: [], modified: ["README.md"], removed: [] }));
		await t.sendWebhook("push", pushPayload(REPO, "main", "a".repeat(40), "b".repeat(40), commits));

		await t.approvalsCheck(pr, ENFORCED);
	});

	it("starts no second Run for a redelivered push", async () => {
		const { t, pr } = await observed();
		const push = t.forge.pushFiles(REPO, "main", { [POLICY_PATH]: stringify(policy("enforce")) });
		await t.sendFilePush(push, { deliveryId: "policy-push-1" });
		await t.approvalsCheck(pr, ENFORCED);

		// A second Run would write the Observe mode result of the Policy that the default branch has now.
		t.forge.setPolicy(REPO, policy("observe"));
		await t.sendFilePush(push, { deliveryId: "policy-push-1" });
		await t.settle();
		await pause(200);

		expect((await t.approvalsCheck(pr)).output?.title).toBe(ENFORCED);
	});

	it("completes each earlier Check neutral with \"No Policy\" when the push deletes the Policy", async () => {
		const { t, pr } = await observed();
		const other = t.forge.addPullRequest({ repo: REPO, number: 2 });
		await t.sendFilePush(t.forge.pushFiles(REPO, "main", { [POLICY_PATH]: undefined }));

		const check = await t.approvalsCheck(pr, "No Policy");
		expect(check.status).toBe("completed");
		expect(check.conclusion).toBe("neutral");
		await t.settle();
		// A pull request that had no Approvals Check gets none.
		expect(t.forge.checks(REPO).filter((c) => c.name === "Open Ship Approvals" && c.headSha === other.headSha)).toEqual([]);
	});

	it("changes no Check with agents.approvals off", async () => {
		const { t, pr } = await observed();
		await t.stop();
		const config = parse(await readFile(t.configPath, "utf8")) as Record<string, unknown>;
		config.agents = { approvals: "off" };
		await writeFile(t.configPath, stringify(config));
		await t.boot();

		await t.sendFilePush(t.forge.pushFiles(REPO, "main", { [POLICY_PATH]: stringify(policy("enforce")) }));
		await t.settle();
		await pause(200);

		expect((await t.approvalsCheck(pr)).output?.title).toBe(OBSERVED);
	});

	it("runs again only the Classifier whose definition changed", async () => {
		const t = (instance = await startOn());
		const classifier = (prompt: string) => ({
			version: 1,
			description: "How risky is this change?",
			model: "classifier",
			prompt,
			outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
		});
		const relaxed = (name: string) => ({ ...rule(`Code (${name})`, ["**"], "comments", 2), override: [{ if: `repo/${name} <= medium`, verdict: { seats: 1 } }] });
		t.forge.setPolicy(REPO, { version: 1, mode: "enforce", run: "parallel", rules: [relaxed("risk_a"), relaxed("risk_b")] });
		t.forge.setClassifier(REPO, "risk_a", classifier("Rate the risk (a)."));
		t.forge.setClassifier(REPO, "risk_b", classifier("Rate the risk (b)."));
		// The new definition of risk_b finds the change risky.
		t.classifier.fallback((context) => classificationMessage({ risk: userText(context).includes("version 2") ? "high" : "low" }));
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Passed with no approval from Open Ship");
		expect(t.classifier.calls).toBe(2);

		const def = ".open-ship/classifiers/risk_b/def.yml";
		await t.sendFilePush(t.forge.pushFiles(REPO, "main", { [def]: stringify(classifier("Rate the risk (b), version 2.")) }));

		// risk_b now keeps its Rule at two Seats; risk_a still relaxes its Rule to one.
		const check = await t.approvalsCheck(pr, "Waiting on human review from any person (2/3)");
		expect(check.output?.summary).toContain("`repo/risk_b`: risk = high");
		expect(check.output?.summary).toContain("`repo/risk_a`: risk = low");
		expect(t.classifier.calls).toBe(3);
	});
});

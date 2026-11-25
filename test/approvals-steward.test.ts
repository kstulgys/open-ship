import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { userText } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";
const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

function gitPullRequest(t: TestInstance, number: number): Promise<FakePullRequest> {
	return t.forge.addGitPullRequest(
		{ repo: REPO, number },
		{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
	);
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("The Steward and the Approvals Check", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** A running Steward session that waits, on a pull request with no failing check. */
	async function waitingSession(number: number): Promise<{ t: TestInstance; pr: FakePullRequest }> {
		const t = (instance = await TestInstance.start());
		// Automatic Reviews are on, so a Policy that reads `open-ship/code_review` can start the Review it needs.
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" }, steward: { mode: "manual" } });
		const pr = await gitPullRequest(t, number);
		await t.sendComment(pr, "@open-ship steward");
		await t.forge.waitFor((f) => f.comments(REPO, number).some((c) => /waits for/.test(c.body)));
		await pause(200);
		return { t, pr };
	}

	it("wakes a running Steward session when the Check waits on an open Important Finding", async () => {
		const { t, pr } = await waitingSession(1);
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 2 },
					override: [{ if: "open-ship/code_review = pass", verdict: { seats: 1 } }],
				},
			],
		});
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so an empty list sums to 1." }]);
		const prompts: string[] = [];
		t.steward.reply((context) => {
			prompts.push(userText(context));
			return fauxAssistantMessage([fauxToolCall("finish_steward", { summary: "Looked at the Finding." })], { stopReason: "toolUse" });
		});
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");

		await t.forge.waitFor(() => prompts.length === 1);
		expect(prompts[0]).toContain("The total starts at 1, so an empty list sums to 1.");
		expect(prompts[0]).toContain("src/sum.ts line 2");
		// The Steward works on the Finding once, however often the Policy is evaluated and the session is woken.
		await t.sendReview(pr, { author: "reviewer", state: "commented" });
		await t.settle();
		await pause(300);
		expect(t.steward.calls).toBe(1);
	});

	it("does not wake the Steward session when the Check waits only on people", async () => {
		const { t, pr } = await waitingSession(2);
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Two people", paths: ["**"], verdict: { open_ship: "comments", seats: 2 } }],
		});
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		await t.settle();
		await pause(300);

		expect(t.steward.calls).toBe(0);
	});

	it("does not wake the Steward session when the Review passes", async () => {
		const { t, pr } = await waitingSession(3);
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [
				{
					purpose: "Code changes",
					paths: ["**"],
					verdict: { open_ship: "comments", seats: 3 },
					override: [{ if: "open-ship/code_review = pass", verdict: { seats: 2 } }],
				},
			],
		});
		await t.sendPullRequest("opened", pr);
		await t.approvalsCheck(pr, "Waiting on human review from any person (1/2)");
		await t.settle();
		await pause(300);

		expect(t.steward.calls).toBe(0);
	});
});

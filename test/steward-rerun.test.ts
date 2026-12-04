import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const FLAKY_LOG = "FAIL test/net.test.ts > fetches the index\nError: connect ETIMEDOUT 140.82.112.3:443";

/** A pull request on a real git repository whose `test` check failed. `actions`: GitHub Actions ran the check. */
async function failingPullRequest(instance: TestInstance, number: number, actions: boolean): Promise<FakePullRequest> {
	const pr = await instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": SUM }, head: { "src/sum.ts": `${SUM}// changed\n` } },
	);
	instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: FLAKY_LOG, actions });
	return pr;
}

/** Wait until the Steward session has used every scripted reply and posted a comment. */
async function stewardSettled(instance: TestInstance, pr: FakePullRequest): Promise<void> {
	await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance.steward.pending === 0);
	await new Promise((resolve) => setTimeout(resolve, 300));
}

describe.each(RUNTIMES)("Steward re-runs a flaky GitHub Actions job (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("re-runs the failed job of the check that the round names, with the app token", async () => {
		instance = await startOn();
		const pr = await failingPullRequest(instance, 61, true);
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("rerun_failed_job", { check_name: "test" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "The test timed out on the network. I re-ran it." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(instance.forge.reruns).toEqual([{ repo: "acme/app", headSha: pr.headSha, name: "test" }]);
		expect(seen).toEqual([expect.objectContaining({ toolName: "rerun_failed_job", isError: false })]);
		expect(instance.forge.pushes).toEqual([]);
	});
	it("refuses a second re-run of the same job on the same head commit, and the round reads why", async () => {
		instance = await startOn();
		const pr = await failingPullRequest(instance, 62, true);
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("rerun_failed_job", { check_name: "test" });
		instance.steward.replyWithToolCall("rerun_failed_job", { check_name: "test" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Re-ran the test job." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(instance.forge.reruns).toHaveLength(1);
		expect(seen).toEqual([
			{ toolName: "rerun_failed_job", isError: true, text: expect.stringMatching(/only once for each head commit/) },
		]);
	});

	it("refuses to re-run a check that GitHub Actions did not run", async () => {
		instance = await startOn();
		const pr = await failingPullRequest(instance, 63, false);
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("rerun_failed_job", { check_name: "test" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Could not re-run it." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(instance.forge.reruns).toEqual([]);
		expect(seen).toEqual([{ toolName: "rerun_failed_job", isError: true, text: expect.stringMatching(/not a GitHub Actions job/) }]);
	});

	it("refuses a check that does not fail on the head commit", async () => {
		instance = await startOn();
		const pr = await failingPullRequest(instance, 64, true);
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("rerun_failed_job", { check_name: "lint" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Nothing to re-run." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(instance.forge.reruns).toEqual([]);
		expect(seen).toEqual([{ toolName: "rerun_failed_job", isError: true, text: expect.stringMatching(/no check named `lint` fails/) }]);
	});

	it("starts a new round when the job fails again after the re-run, and that round cannot re-run it", async () => {
		instance = await startOn();
		const pr = await failingPullRequest(instance, 65, true);
		instance.steward.replyWithToolCall("rerun_failed_job", { check_name: "test" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "The test timed out on the network. I re-ran it." });
		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);
		expect(instance.forge.reruns).toHaveLength(1);

		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("rerun_failed_job", { check_name: "test" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "It fails again. The cause is not flaky." });
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: FLAKY_LOG, actions: true });
		await instance.sendCheckRun(pr, { name: "test", conclusion: "failure" });
		await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 1 && instance!.steward.pending === 0);

		expect(instance.forge.reruns).toHaveLength(1);
		expect(seen).toEqual([{ toolName: "rerun_failed_job", isError: true, text: expect.stringMatching(/only once for each head commit/) }]);
	});
});

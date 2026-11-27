import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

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

describe("Steward re-runs a flaky GitHub Actions job", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("re-runs the failed job of the check that the round names, with the app token", async () => {
		instance = await TestInstance.start();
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
});

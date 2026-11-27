import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/** A pull request on a real git repository whose \`test\` check fails. */
async function failingPullRequest(instance: TestInstance, number: number): Promise<FakePullRequest> {
	const pr = await instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
	);
	instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

/** Wait until the Steward session has used every scripted reply and posted a comment. */
async function stewardSettled(instance: TestInstance, pr: FakePullRequest, timeout?: number): Promise<void> {
	await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance.steward.pending === 0, timeout);
	await new Promise((resolve) => setTimeout(resolve, 300));
}

/** An Instance config with these Sandbox environments, on the local backend. */
function withEnvironments(environments: Record<string, unknown>, extra: Record<string, unknown> = {}): TestInstanceOptions["config"] {
	return (c) => (c.sandbox = { backend: "local", allow_unsafe_local: true, environments, ...extra });
}

describe("Sandbox environments", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("gives a command in a round each variable that the selected environment names, and no other", async () => {
		instance = await TestInstance.start({
			config: withEnvironments({ ci: { env: ["NPM_TOKEN"] } }),
			env: { NPM_TOKEN: "canary-npm-token-1", OTHER_TOKEN: "canary-other-token-2" },
		});
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", environment: "ci" } });
		const pr = await failingPullRequest(instance, 1);
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("bash", { command: "env" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("NPM_TOKEN=canary-npm-token-1") });
		expect(seen[0]!.text).not.toContain("canary-other-token-2");
		expect(seen[0]!.text).not.toContain("OTHER_TOKEN");
	});
});

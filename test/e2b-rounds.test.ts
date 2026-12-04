// The e2b Sandbox backend in Steward rounds on the Instance program, on the fake E2B of test/harness/fake-e2b.ts. The
// fake runs each command and the pi-env daemon on the test host, so the code bundle, the setup script and the coding
// tools really run. The old runtime cannot take a fake E2B, so these cases run on the Instance program only. The opt-in
// test against real E2B is in test/e2b-contract.test.ts, and the Sandbox lifecycle cases are in
// test/sandbox-lifecycle.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeE2b } from "./harness/fake-e2b.ts";
import type { FakeForge, FakePullRequest } from "./harness/fake-forge.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

const API_KEY = "e2b_fake_key_for_round_tests";
const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

async function failingPullRequest(forge: FakeForge, number: number): Promise<FakePullRequest> {
	const pr = await forge.addGitPullRequest({ repo: "acme/app", number }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
	forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

describe("Steward rounds on the e2b backend (fake E2B)", () => {
	let instance: TestInstance | undefined;
	let e2b: FakeE2b;
	beforeEach(async () => {
		e2b = await FakeE2b.start(API_KEY);
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await e2b.dispose();
	});

	function onE2b(sandbox: Record<string, unknown> = {}, env: Record<string, string> = {}): TestInstanceOptions {
		return {
			runtime: "alchemy",
			sandboxes: e2b,
			config: (c) => (c.sandbox = { backend: "e2b", ...sandbox }),
			env: { E2B_API_KEY: API_KEY, ...env },
		};
	}

	const stewardSandboxes = () => e2b.created.filter((id) => id.startsWith("steward-"));

	it(
		"runs a round in its own E2B Sandbox, runs the setup script with the variables, pushes the fix and removes the Sandbox",
		async () => {
			instance = await TestInstance.start(
				onE2b(
					{
						environments: { ci: { env: ["CI_CANARY"], setup: 'printf "setup saw %s" "$CI_CANARY" > "$HOME/setup.txt"\n' } },
						default_environment: "ci",
					},
					{ CI_CANARY: "canary-e2b-variable-1" },
				),
			);
			const pr = await failingPullRequest(instance.forge, 71);
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: 'git log --oneline -1; cat "$HOME/setup.txt"; echo; env' });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "edit", {
				path: "src/sum.ts",
				edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
			});
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed on E2B." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, 60_000);
			await instance.forge.waitFor(() => stewardSandboxes().length > 0 && e2b.live().length === 0, 30_000);

			const text = seen[0]!.text;
			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false });
			expect(text).toContain("Change for pull request 71");
			expect(text).toContain("setup saw canary-e2b-variable-1");
			expect(text).toContain("CI_CANARY=canary-e2b-variable-1");
			expect(text).not.toContain("E2B_API_KEY");
			expect(text).not.toContain(API_KEY);
			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			expect(stewardSandboxes()).toHaveLength(1);
		},
		120_000,
	);

	it(
		"continues a round in the same E2B Sandbox after an Instance restart",
		async () => {
			instance = await TestInstance.start(onE2b());
			const pr = await failingPullRequest(instance.forge, 72);
			instance.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
			const hung = instance.steward.hang();

			await instance.sendComment(pr, "@open-ship steward");
			await hung.reached;
			await instance.stop();
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed after a restart." });
			await instance.boot();
			await instance.forge.waitFor((f) => f.pushes.length === 1 && instance!.steward.pending === 0, 60_000);

			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			expect(stewardSandboxes()).toHaveLength(1);
		},
		120_000,
	);
});

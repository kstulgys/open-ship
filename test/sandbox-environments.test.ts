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

	it("runs the setup script of the default environment before the model's first command, and keeps the files it adds out of the push", async () => {
		instance = await TestInstance.start({
			config: withEnvironments(
				{ ci: { env: ["NPM_TOKEN"], setup: 'printf "setup saw %s" "$NPM_TOKEN" > "$HOME/setup.txt"\nmkdir -p node_modules && echo x > node_modules/x.js\n' } },
				{ default_environment: "ci" },
			),
			env: { NPM_TOKEN: "canary-npm-token-3" },
		});
		const pr = await failingPullRequest(instance, 2);
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("bash", { command: 'cat "$HOME/setup.txt"' });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "edit", {
			path: "src/sum.ts",
			edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
		});
		instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("setup saw canary-npm-token-3") });
		const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commits).toHaveLength(1);
		expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
		await expect(instance.forge.fileAt("acme/app", commits[0]!.sha, "node_modules/x.js")).rejects.toThrow(/does not exist/);
	});

	it("ends the round with a comment that shows the end of the output when the setup script fails", async () => {
		instance = await TestInstance.start({
			config: withEnvironments(
				{ ci: { setup: 'for i in $(seq 1 2000); do echo "noise line $i"; done\necho "npm ERR! 404 canary-missing-package" >&2\nexit 7\n' } },
				{ default_environment: "ci" },
			),
		});
		const pr = await failingPullRequest(instance, 3);

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		const [comment, ...rest] = instance.forge.comments("acme/app", 3);
		expect(rest).toEqual([]);
		expect(comment!.body).toContain("setup script");
		expect(comment!.body).toContain("exit code 7");
		expect(comment!.body).toContain("noise line 2000\nnpm ERR! 404 canary-missing-package");
		expect(comment!.body).not.toContain("noise line 1\n");
		expect(instance.steward.calls).toBe(0);
		expect(instance.forge.pushes).toEqual([]);
	});

	it("posts an error comment and runs no model when the Repo config selects an environment that the Instance config lacks", async () => {
		instance = await TestInstance.start({ config: withEnvironments({ ci: {} }) });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", environment: "nope" } });
		const pr = await failingPullRequest(instance, 4);

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		const [comment, ...rest] = instance.forge.comments("acme/app", 4);
		expect(rest).toEqual([]);
		expect(comment!.body).toContain("`nope`");
		expect(comment!.body).toContain("steward.environment");
		expect(instance.steward.calls).toBe(0);
	});
});

describe("A Repo config that selects a Sandbox environment", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const DIFF = "diff --git a/.open-ship/config.yml b/.open-ship/config.yml\n";

	it("gets an error in the Repo config check comment when the Instance config has no environment of that name", async () => {
		instance = await TestInstance.start({ config: withEnvironments({ ci: {} }) });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 5, diff: DIFF });
		instance.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "steward:\n  mode: manual\n  environment: cii\n");
		await instance.sendPullRequest("opened", pr);
		await instance.forge.waitFor((f) => f.comments("acme/app", 5).length > 0);

		const body = instance.forge.comments("acme/app", 5)[0]!.body;
		expect(body).toContain("1 error");
		expect(body).toContain("`steward.environment`");
		expect(body).toContain("`cii`");
		expect(body).toContain("default, ci");
	});

	it("gets no comment when the environment exists", async () => {
		instance = await TestInstance.start({ config: withEnvironments({ ci: {} }) });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 6, diff: DIFF });
		instance.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "steward:\n  mode: manual\n  environment: ci\n");
		await instance.sendPullRequest("opened", pr);
		await instance.settle();

		expect(instance.forge.comments("acme/app", 6)).toEqual([]);
	});
});

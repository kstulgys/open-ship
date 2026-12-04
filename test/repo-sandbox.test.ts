import { readdir, readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { FakeRemoteSandboxes } from "./harness/fake-remote-sandboxes.ts";
import { exists } from "../src/shared/files.ts";
import { type ScriptedContext, type ToolResultSeen, userText } from "./harness/scripted-models.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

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

const CONFIG_DIFF = "diff --git a/.open-ship/config.yml b/.open-ship/config.yml\n";

/** Wait until the Steward session has used every scripted reply and posted a comment. */
async function stewardSettled(instance: TestInstance, pr: FakePullRequest): Promise<void> {
	await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance.steward.pending === 0);
	await new Promise((resolve) => setTimeout(resolve, 300));
}

function toolCall(name: string, args: JsonObject) {
	return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

/** An Instance config on the local backend, with these \`sandbox\` keys. */
function withSandbox(extra: Record<string, unknown>): TestInstanceOptions["config"] {
	return (c) => (c.sandbox = { backend: "local", allow_unsafe_local: true, ...extra });
}

/** Run one Steward round that only finishes, and return the prompt of its first model request. */
async function roundPromptOf(instance: TestInstance, pr: FakePullRequest): Promise<string> {
	let prompt = "";
	instance.steward.reply((context: ScriptedContext) => {
		prompt = userText(context);
		return toolCall("finish_steward", { summary: "Looked." });
	});
	await instance.sendComment(pr, "@open-ship steward");
	await stewardSettled(instance, pr);
	return prompt;
}

describe.each(RUNTIMES)("The round prompt (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("asks the model to find the toolchain, install the dependencies and reproduce each failing check when no setup script runs", async () => {
		instance = await startOn({ config: withSandbox({}) });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		const pr = await failingPullRequest(instance, 1);

		const prompt = await roundPromptOf(instance, pr);

		expect(prompt).toContain("No setup script ran");
		for (const file of ["package-lock.json", "pnpm-lock.yaml", "pyproject.toml", "go.mod", "Cargo.toml", ".nvmrc", ".tool-versions", ".github/workflows/*.yml"]) {
			expect(prompt).toContain(file);
		}
		expect(prompt).toContain("Install the dependencies with the project's own commands");
		expect(prompt).toContain("For each failing check, if any: run its command to reproduce the failure");
		expect(prompt).toContain("steward.sandbox");
	});

	it("says that the workspace is prepared, and points to the CI workflow files, when a setup script runs", async () => {
		instance = await startOn({ config: withSandbox({ environments: { default: { setup: "true" } } }) });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		const pr = await failingPullRequest(instance, 2);

		const prompt = await roundPromptOf(instance, pr);

		expect(prompt).toContain("the workspace is prepared");
		expect(prompt).toContain(".github/workflows/*.yml");
		expect(prompt).toContain("For each failing check, if any: run its command to reproduce the failure");
		expect(prompt).not.toContain("Run the command of each failing check");
		expect(prompt).not.toContain("No setup script ran");
	});

	it("shows the note of push in the push comment, so the model can say what it could not install", async () => {
		instance = await startOn({ config: withSandbox({}) });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		const pr = await failingPullRequest(instance, 3);
		instance.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		instance.steward.replyWithToolCall("push", {
			message: "Start the sum at 0",
			note: "I could not run the tests: the private registry npm.acme.dev needs a token. A Sandbox secret NPM_TOKEN would let me install.",
		});
		instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		const pushComment = instance.forge.comments("acme/app", 3).find((c) => c.body.includes("pushed 1 commit"));
		expect(pushComment?.body).toContain("> I could not run the tests: the private registry npm.acme.dev needs a token.");
	});
});

describe.each(RUNTIMES)("A setup script in the Repo config (steward.sandbox) (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("runs the setup script of the base branch in the Sandbox before the model, and not the one of the head branch", async () => {
		instance = await startOn({ config: withSandbox({ repo_environments: true }) });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { setup: 'echo "base setup ran" > "$HOME/base.txt"' } } });
		const pr = await failingPullRequest(instance, 11);
		const head = { steward: { mode: "manual", sandbox: { setup: 'echo "head setup ran" > "$HOME/head.txt"' } } };
		instance.forge.setRepoConfig("acme/app", head, pr.headRef);
		instance.forge.setRepoConfig("acme/app", head, pr.headSha);
		let prompt = "";
		const seen: ToolResultSeen[] = [];
		instance.steward.reply((context: ScriptedContext) => {
			prompt = userText(context);
			return toolCall("bash", { command: 'cat "$HOME/base.txt"; ls "$HOME"' });
		});
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("base setup ran") });
		expect(seen[0]!.text).not.toContain("head.txt");
		expect(prompt).toContain("the workspace is prepared");
	});
});

describe.each(RUNTIMES)("Sandbox secrets of a Repo config (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("give each Sandbox command a secret that sandbox.repo_secrets allows, and no other variable of the Instance environment", async () => {
		instance = await startOn({
			config: withSandbox({ repo_environments: true, repo_secrets: ["NPM_TOKEN", "PYPI_TOKEN"] }),
			env: { NPM_TOKEN: "canary-npm-token-21", PYPI_TOKEN: "canary-pypi-token-22", OTHER_TOKEN: "canary-other-token-23" },
		});
		instance.forge.setRepoConfig("acme/app", {
			steward: { mode: "manual", sandbox: { setup: 'printf "setup saw %s" "$NPM_TOKEN" > "$HOME/setup.txt"', secrets: ["NPM_TOKEN"] } },
		});
		const pr = await failingPullRequest(instance, 21);
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("bash", { command: 'cat "$HOME/setup.txt"; echo; env' });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(seen[0]).toMatchObject({ toolName: "bash", isError: false });
		expect(seen[0]!.text).toContain("setup saw canary-npm-token-21");
		expect(seen[0]!.text).toContain("NPM_TOKEN=canary-npm-token-21");
		expect(seen[0]!.text).not.toContain("canary-pypi-token-22");
		expect(seen[0]!.text).not.toContain("canary-other-token-23");
	});

	it("are hidden as *** in the comment that shows the output of a setup script that fails", async () => {
		instance = await startOn({
			config: withSandbox({ repo_environments: true, repo_secrets: ["NPM_TOKEN"] }),
			env: { NPM_TOKEN: "canary-npm-token-24" },
		});
		instance.forge.setRepoConfig("acme/app", {
			steward: {
				mode: "manual",
				sandbox: { setup: 'echo "token is $NPM_TOKEN"\nprintf "%s" "$NPM_TOKEN" | base64\nexit 3\n', secrets: ["NPM_TOKEN"] },
			},
		});
		const pr = await failingPullRequest(instance, 24);

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		const [comment, ...rest] = instance.forge.comments("acme/app", 24);
		expect(rest).toEqual([]);
		expect(comment!.body).toContain("exit code 3");
		expect(comment!.body).toContain("token is ***");
		expect(comment!.body).not.toContain("canary-npm-token-24");
		expect(comment!.body).not.toContain(Buffer.from("canary-npm-token-24").toString("base64"));
	});

	it("is a Repo config error in the Repo config check comment when sandbox.repo_secrets does not allow the name", async () => {
		instance = await startOn({
			config: withSandbox({ repo_environments: true, repo_secrets: ["NPM_TOKEN"] }),
			env: { NPM_TOKEN: "t" },
		});
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 22, diff: CONFIG_DIFF });
		instance.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "steward:\n  mode: manual\n  sandbox:\n    secrets: [AWS_SECRET_ACCESS_KEY]\n");
		await instance.sendPullRequest("opened", pr);
		await instance.forge.waitFor((f) => f.comments("acme/app", 22).length > 0);

		const body = instance.forge.comments("acme/app", 22)[0]!.body;
		expect(body).toContain("1 error");
		expect(body).toContain("`steward.sandbox.secrets[0]`");
		expect(body).toContain("`AWS_SECRET_ACCESS_KEY`");
		expect(body).toContain("allowed: NPM_TOKEN");
	});
});

describe.each(RUNTIMES)("steward.sandbox without sandbox.repo_environments (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("is the unknown-key error in the Repo config check comment", async () => {
		instance = await startOn({ config: withSandbox({}) });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 31, diff: CONFIG_DIFF });
		instance.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "steward:\n  mode: manual\n  sandbox:\n    setup: npm ci\n");
		await instance.sendPullRequest("opened", pr);
		await instance.forge.waitFor((f) => f.comments("acme/app", 31).length > 0);

		const body = instance.forge.comments("acme/app", 31)[0]!.body;
		expect(body).toContain("1 error");
		expect(body).toContain("`steward.sandbox`: unknown key (known keys here: mode, authors, bots, environment, update_branch, sandbox_size)");
	});

	it("never runs the setup script of the base branch: the round runs in the default environment, as before", async () => {
		instance = await startOn({ config: withSandbox({}) });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { setup: 'echo ran > "$HOME/base.txt"' } } });
		const pr = await failingPullRequest(instance, 32);
		let prompt = "";
		const seen: ToolResultSeen[] = [];
		instance.steward.reply((context: ScriptedContext) => {
			prompt = userText(context);
			return toolCall("bash", { command: 'ls "$HOME"' });
		});
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(seen[0]).toMatchObject({ toolName: "bash", isError: false });
		expect(seen[0]!.text).not.toContain("base.txt");
		expect(prompt).toContain("No setup script ran");
	});

	it("is an error with sandbox.repo_environments too when the Repo config also sets steward.environment", async () => {
		instance = await startOn({ config: withSandbox({ repo_environments: true, environments: { ci: {} } }) });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 33, diff: CONFIG_DIFF });
		instance.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "steward:\n  environment: ci\n  sandbox:\n    setup: npm ci\n");
		await instance.sendPullRequest("opened", pr);
		await instance.forge.waitFor((f) => f.comments("acme/app", 33).length > 0);

		expect(instance.forge.comments("acme/app", 33)[0]!.body).toContain("`steward.sandbox`: set steward.sandbox or steward.environment, not both");
	});
});

describe.each(RUNTIMES)("check-config and the Instance config keys sandbox.repo_environments and sandbox.repo_secrets (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("lists that Repo configs can define a Sandbox environment, with the names of the Sandbox secrets and never their values", async () => {
		instance = await startOn({
			boot: false,
			config: withSandbox({ repo_environments: true, repo_secrets: ["NPM_TOKEN"] }),
			env: { NPM_TOKEN: "canary-npm-token-41" },
		});
		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("Sandbox environments of Repo configs (steward.sandbox): on, image of the default environment, Sandbox secrets NPM_TOKEN");
		expect(output.stdout).not.toContain("canary-npm-token-41");
	});

	it("says that Repo configs cannot define a Sandbox environment without the key", async () => {
		instance = await startOn({ boot: false, config: withSandbox({}) });
		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("Sandbox environments of Repo configs (steward.sandbox): off");
	});

	it("refuses a Sandbox secret that holds an Instance secret, a secret that is not set, and repo_secrets without repo_environments", async () => {
		const options: TestInstanceOptions = {
			config: withSandbox({ repo_secrets: ["GITHUB_WEBHOOK_SECRET", "NOT_SET_ANYWHERE"] }),
		};
		const error = await startOn(options).catch((e: unknown) => e as Error);
		for (const issue of [
			"sandbox.repo_secrets: applies only with sandbox.repo_environments: true",
			"sandbox.repo_secrets[0]: GITHUB_WEBHOOK_SECRET holds the webhook secret; an Instance secret never enters a Sandbox",
			"sandbox.repo_secrets[1]: the environment variable NOT_SET_ANYWHERE is not set",
		]) {
			expect((error as Error).message).toContain(issue);
		}
		instance = await startOn({ ...options, boot: false });
		await expect(instance.checkConfigOutput()).rejects.toThrow("sandbox.repo_secrets: applies only with sandbox.repo_environments: true");
	});

	it("checks steward.sandbox in the Default Repo config against sandbox.repo_secrets", async () => {
		const error = await startOn({
			config: (c) => {
				c.sandbox = { backend: "local", allow_unsafe_local: true, repo_environments: true };
				c.repo_defaults = { steward: { mode: "manual", sandbox: { secrets: ["NPM_TOKEN"] } } };
			},
		}).catch((e: unknown) => e as Error);

		expect((error as Error).message).toContain("repo_defaults: `steward.sandbox.secrets[0]`: the Instance config allows no Sandbox secret `NPM_TOKEN`");
	});
});

describe.each(RUNTIMES)("steward.sandbox on the remote backend (fake Sandbox service) (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const TOKEN = "remote-sandbox-token-for-repo-environments";
	let instance: TestInstance | undefined;
	let service: FakeRemoteSandboxes | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await service?.close();
		service = undefined;
	});

	it("creates the Sandbox with the setup script, the network, only the Sandbox secrets and the sandbox_size of the Repo config", async () => {
		service = await FakeRemoteSandboxes.start(TOKEN);
		const url = service.url;
		instance = await startOn({
			config: (c) => (c.sandbox = { backend: "remote", remote: { url }, repo_environments: true, repo_secrets: ["NPM_TOKEN", "PYPI_TOKEN"] }),
			env: { REMOTE_SANDBOX_TOKEN: TOKEN, NPM_TOKEN: "canary-npm-token-51", PYPI_TOKEN: "canary-pypi-token-52" },
		});
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox_size: "large", sandbox: { setup: "true", secrets: ["NPM_TOKEN"], network: "off" } } });
		const pr = await failingPullRequest(instance, 51);
		instance.steward.replyWithToolCall("finish_steward", { summary: "Looked." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		const created = service.created.filter((c) => c.id.startsWith("steward-"));
		expect(created).toHaveLength(1);
		expect(created[0]!.environment).toMatchObject({ setup: "true", network: "off", env: { NPM_TOKEN: "canary-npm-token-51" } });
		expect(created[0]!.environment.name).toMatch(/^repo\./);
		expect(Object.keys(created[0]!.environment.env)).toEqual(["NPM_TOKEN"]);
		expect(created[0]!.size).toBe("large");
	});

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("after an Instance restart, opens the Sandbox only with the network off of the Repo config, and destroys it when the service reports the network on", async () => {
		service = await FakeRemoteSandboxes.start(TOKEN);
		const url = service.url;
		instance = await startOn({
			config: (c) => (c.sandbox = { backend: "remote", remote: { url }, repo_environments: true }),
			env: { REMOTE_SANDBOX_TOKEN: TOKEN },
		});
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { setup: "true", network: "off" } } });
		const pr = await failingPullRequest(instance, 52);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		const sandboxId = service.created.find((c) => c.id.startsWith("steward-"))!.id;
		service.reportedNetwork = "on";
		const execsBefore = service.execs.length;
		instance.steward.replyWithToolCall("bash", { command: "echo network-on" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Looked." });
		await instance.boot();
		await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => c.body.includes("network: off")), 60_000);

		expect(service.destroyed).toContain(sandboxId);
		expect(service.execs.slice(execsBefore).some((e) => e.argv.join(" ").includes("network-on"))).toBe(false);
	}, 120_000);

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("after an Instance restart, keeps the network off of the round when the base branch turns the network on, and destroys the Sandbox when the service reports the network on", async () => {
		service = await FakeRemoteSandboxes.start(TOKEN);
		const url = service.url;
		instance = await startOn({
			config: (c) => (c.sandbox = { backend: "remote", remote: { url }, repo_environments: true }),
			env: { REMOTE_SANDBOX_TOKEN: TOKEN },
		});
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { setup: "true", network: "off" } } });
		const pr = await failingPullRequest(instance, 55);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		const sandboxId = service.created.find((c) => c.id.startsWith("steward-"))!.id;
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { setup: "true", network: "on" } } });
		service.reportedNetwork = "on";
		const execsBefore = service.execs.length;
		instance.steward.replyWithToolCall("bash", { command: "echo network-on" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Looked." });
		await instance.boot();
		await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => c.body.includes("network: off")), 60_000);

		expect(service.destroyed).toContain(sandboxId);
		expect(service.execs.slice(execsBefore).some((e) => e.argv.join(" ").includes("network-on"))).toBe(false);
	}, 120_000);

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("after an Instance restart, destroys the Sandbox of a Repo environment when a Spend limit stops the round", async () => {
		service = await FakeRemoteSandboxes.start(TOKEN);
		const url = service.url;
		instance = await startOn({
			config: (c) => (c.sandbox = { backend: "remote", remote: { url }, repo_environments: true }),
			env: { REMOTE_SANDBOX_TOKEN: TOKEN },
		});
		const sandbox = { setup: "true", network: "off" };
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox } });
		const pr = await failingPullRequest(instance, 53);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		const sandboxId = service.created.find((c) => c.id.startsWith("steward-"))!.id;
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox }, spend_limits: { steward_per_pull_request: 0 } });
		await instance.boot();
		await instance.forge.waitFor(() => service!.destroyed.includes(sandboxId), 60_000);

		expect(service.destroyed).toContain(sandboxId);
	}, 120_000);
	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("after an Instance restart, destroys the Sandbox of a Repo environment when a Spend limit stops the round and the Repo config on the base branch is no longer valid", async () => {
		service = await FakeRemoteSandboxes.start(TOKEN);
		const url = service.url;
		instance = await startOn({
			config: (c) => (c.sandbox = { backend: "remote", remote: { url }, repo_environments: true }),
			env: { REMOTE_SANDBOX_TOKEN: TOKEN },
		});
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { setup: "true", network: "off" } } });
		const pr = await failingPullRequest(instance, 54);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		const sandboxId = service.created.find((c) => c.id.startsWith("steward-"))!.id;
		// The Instance Spend limit is reached, and the Repo config that defined the environment is now invalid.
		const config = parse(await readFile(instance.configPath, "utf8")) as Record<string, unknown>;
		await writeFile(instance.configPath, stringify({ ...config, spend_limit: 0 }));
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", not_a_key: true } });
		await instance.boot();
		await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => c.body.includes("**Open Ship Steward** paused")), 60_000);

		expect(service.live()).not.toContain(sandboxId);
		expect(service.destroyed).toContain(sandboxId);
	}, 120_000);

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("after an Instance restart, ends a failed round with the error of the round, removes the host mirror and releases the head branch, when the Sandbox service cannot destroy the Sandbox", async () => {
		service = await FakeRemoteSandboxes.start(TOKEN);
		const url = service.url;
		instance = await startOn({
			config: (c) => (c.sandbox = { backend: "remote", remote: { url }, repo_environments: true, repo_secrets: ["NPM_TOKEN"] }),
			env: { REMOTE_SANDBOX_TOKEN: TOKEN, NPM_TOKEN: "canary-npm-token-56" },
		});
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { secrets: ["NPM_TOKEN"] } } });
		const pr = await failingPullRequest(instance, 56);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		const sandboxId = service.created.find((c) => c.id.startsWith("steward-"))!.id;
		const mirror = join(instance.dataDir, "steward", `${sandboxId}.git`);
		expect(await exists(mirror)).toBe(true);
		// The Operator took back the Sandbox secret, so the round fails. Then the Sandbox service refuses the destroy.
		const config = parse(await readFile(instance.configPath, "utf8")) as Record<string, any>;
		delete config.sandbox.repo_secrets;
		await writeFile(instance.configPath, stringify(config));
		service.refuseDestroys = 1;
		await instance.boot();
		await instance.forge.waitFor(
			(f) => f.comments(pr.repo, pr.number).some((c) => c.body.includes("failed with an error")) && f.released.includes(`acme/app:${pr.headRef}`),
			60_000,
		);

		const comment = instance.forge.comments(pr.repo, pr.number).find((c) => c.body.includes("failed with an error"))!;
		expect(comment.body).toContain("no longer allows the Sandbox secret `NPM_TOKEN`");
		expect(comment.body).not.toContain("destroy refused");
		expect(await exists(mirror)).toBe(false);
		expect(service.live()).toContain(sandboxId);
	}, 120_000);
});

describe.each(RUNTIMES)("The Sandbox environment of a round, across an Instance restart (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** The comments of the pull request that say that a round pushed no change. */
	const doneComments = (pr: FakePullRequest) => instance!.forge.comments(pr.repo, pr.number).filter((c) => c.body.includes("pushed no change"));

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("keeps the Sandbox secrets of the round when steward.sandbox on the base branch changes mid-round, and the next round uses the new ones", async () => {
		instance = await startOn({
			config: withSandbox({ repo_environments: true, repo_secrets: ["NPM_TOKEN", "PYPI_TOKEN"] }),
			env: { NPM_TOKEN: "canary-npm-token-61", PYPI_TOKEN: "canary-pypi-token-62" },
		});
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { secrets: ["NPM_TOKEN"] } } });
		const pr = await failingPullRequest(instance, 61);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { secrets: ["PYPI_TOKEN"] } } });
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("bash", { command: "env" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked." });
		await instance.boot();
		await instance.forge.waitFor(() => doneComments(pr).length === 1, 60_000);

		expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("NPM_TOKEN=canary-npm-token-61") });
		expect(seen[0]!.text).not.toContain("canary-pypi-token-62");

		instance.steward.replyWithToolCall("bash", { command: "env" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked again." });
		await instance.sendComment(pr, "@open-ship look at the test again");
		await instance.forge.waitFor(() => doneComments(pr).length === 2, 60_000);

		expect(seen[1]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("PYPI_TOKEN=canary-pypi-token-62") });
		expect(seen[1]!.text).not.toContain("canary-npm-token-61");
	}, 120_000);

	/** The Sandboxes of Steward rounds that exist on the local backend. */
	const stewardSandboxes = async () => (await readdir(join(instance!.dataDir, "sandboxes")).catch(() => [])).filter((n) => n.startsWith("steward-"));

	/** Wait until no Sandbox of a Steward round exists: the error end removes it after its comment. */
	async function noStewardSandboxes(): Promise<string[]> {
		for (let i = 0; i < 100 && (await stewardSandboxes()).length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 100));
		return stewardSandboxes();
	}

	/** Change the Instance config file while the Instance is stopped. */
	async function changeInstanceConfig(change: (config: Record<string, any>) => void): Promise<void> {
		const config = parse(await readFile(instance!.configPath, "utf8")) as Record<string, any>;
		change(config);
		await writeFile(instance!.configPath, stringify(config));
	}

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("gives the commands and the push of a resumed subagent the variables of the round's environment", async () => {
		instance = await startOn({ config: withSandbox({ environments: { ci: { env: ["CI_TOKEN"] } } }), env: { CI_TOKEN: "canary-ci-token-65" } });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", environment: "ci" } });
		const pr = await failingPullRequest(instance, 65);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("bash", { command: 'printf "%s" "$CI_TOKEN" > token.txt; env' });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "push", { message: "Write the token file" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Pushed." });
		await instance.boot();
		await instance.forge.waitFor(
			(f) => f.comments(pr.repo, pr.number).some((c) => c.body.includes("Write the token file")) && instance!.steward.pending === 0,
			60_000,
		);

		expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("CI_TOKEN=canary-ci-token-65") });
		expect(seen[1]).toMatchObject({ toolName: "push", isError: false });
	}, 120_000);

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("ends the round with an error comment, and removes its Sandbox, when the Operator removed its environment during a restart", async () => {
		instance = await startOn({ config: withSandbox({ environments: { ci: { env: ["CI_TOKEN"] } } }), env: { CI_TOKEN: "canary-ci-token-63" } });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", environment: "ci" } });
		const pr = await failingPullRequest(instance, 63);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		expect(await stewardSandboxes()).toHaveLength(1);
		await changeInstanceConfig((c) => delete c.sandbox.environments);
		await instance.boot();
		await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => c.body.includes("failed with an error")), 60_000);

		const comment = instance.forge.comments(pr.repo, pr.number).find((c) => c.body.includes("failed with an error"))!;
		expect(comment.body).toContain("no longer has the Sandbox environment `ci`");
		expect(await noStewardSandboxes()).toEqual([]);
	}, 120_000);

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("ends the round with an error comment, and removes its Sandbox, when the Operator took back its Sandbox secret during a restart", async () => {
		instance = await startOn({
			config: withSandbox({ repo_environments: true, repo_secrets: ["NPM_TOKEN"] }),
			env: { NPM_TOKEN: "canary-npm-token-64" },
		});
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", sandbox: { secrets: ["NPM_TOKEN"] } } });
		const pr = await failingPullRequest(instance, 64);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		expect(await stewardSandboxes()).toHaveLength(1);
		await changeInstanceConfig((c) => delete c.sandbox.repo_secrets);
		await instance.boot();
		await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => c.body.includes("failed with an error")), 60_000);

		const comment = instance.forge.comments(pr.repo, pr.number).find((c) => c.body.includes("failed with an error"))!;
		expect(comment.body).toContain("no longer allows the Sandbox secret `NPM_TOKEN`");
		expect(comment.body).not.toContain("canary-npm-token-64");
		expect(await noStewardSandboxes()).toEqual([]);
	}, 120_000);

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("removes the Sandbox of the round at a stop after a restart, also when the Forge cannot read the Repo config on the base branch", async () => {
		instance = await startOn({ config: withSandbox({}) });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		const pr = await failingPullRequest(instance, 68);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		expect(await stewardSandboxes()).toHaveLength(1);
		instance.forge.failReads(".open-ship/config.yml", "Forge answered 502 Bad Gateway");
		await instance.boot();
		await instance.sendComment(pr, "@open-ship stop");
		await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => c.body.includes("**Open Ship Steward** stopped")), 60_000);

		expect(await noStewardSandboxes()).toEqual([]);
		await instance.forge.waitFor((f) => f.labels(pr.repo, pr.number).length === 0, 60_000);
	}, 120_000);

	/** Remove the Sandbox environment from the durable state of the stopped Instance, as in a round from before the descriptor. */
	function dropDescriptor(where: "round" | "workspace"): number {
		const db = new DatabaseSync(join(instance!.dataDir, "state.sqlite"));
		try {
			const sql =
				where === "round"
					? "UPDATE tasks SET record = json_remove(record, '$.state.checkpoint.state.environment') WHERE json_extract(record, '$.kind') = 'openship.steward' AND json_extract(record, '$.state.checkpoint.state.environment') IS NOT NULL"
					: "UPDATE document_revisions SET content = json_remove(content, '$.environment') WHERE json_extract(content, '$.sandboxId') IS NOT NULL AND json_extract(content, '$.environment') IS NOT NULL";
			return Number(db.prepare(sql).run().changes);
		} finally {
			db.close();
		}
	}

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("ends a round whose durable state has no Sandbox environment with an error comment, removes its Sandbox, and the next event starts a new round", async () => {
		instance = await startOn({ config: withSandbox({}) });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		const pr = await failingPullRequest(instance, 66);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		expect(await stewardSandboxes()).toHaveLength(1);
		expect(dropDescriptor("round")).toBe(1);
		await instance.boot();
		await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => c.body.includes("failed with an error")), 60_000);

		const comment = instance.forge.comments(pr.repo, pr.number).find((c) => c.body.includes("failed with an error"))!;
		expect(comment.body).toContain("has no Sandbox environment");
		expect(await noStewardSandboxes()).toEqual([]);

		instance.steward.replyWithToolCall("finish_steward", { summary: "Looked." });
		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => doneComments(pr).length === 1, 60_000);
	}, 120_000);

	// The test harness keeps no host state across a restart of the new runtime yet: ticket 05 adds it.
	it.skipIf(runtime === "alchemy")("gives the coding tools and the push of a resumed subagent no Sandbox when its workspace has no Sandbox environment", async () => {
		instance = await startOn({ config: withSandbox({ environments: { ci: { env: ["CI_TOKEN"] } } }), env: { CI_TOKEN: "canary-ci-token-67" } });
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", environment: "ci" } });
		const pr = await failingPullRequest(instance, 67);
		const hung = instance.steward.hang();

		await instance.sendComment(pr, "@open-ship steward");
		await hung.reached;
		await instance.stop();
		expect(dropDescriptor("workspace")).toBeGreaterThan(0);
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("bash", { command: "env" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "push", { message: "Change nothing" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked." });
		await instance.boot();
		await instance.forge.waitFor(() => doneComments(pr).length === 1, 60_000);

		expect(seen[0]).toMatchObject({ toolName: "bash", isError: true, text: expect.stringContaining("No execution environment") });
		expect(seen[0]!.text).not.toContain("canary-ci-token-67");
		expect(seen[1]).toMatchObject({ toolName: "push", isError: true, text: expect.stringContaining("no Sandbox environment") });
	}, 120_000);
});

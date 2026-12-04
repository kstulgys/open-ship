import { spawnSync } from "node:child_process";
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

describe.each(RUNTIMES)("Sandbox environments (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("gives a command in a round each variable that the selected environment names, and no other", async () => {
		instance = await startOn({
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
		instance = await startOn({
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
		instance = await startOn({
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
		instance = await startOn({ config: withEnvironments({ ci: {} }) });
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

describe.each(RUNTIMES)("A Repo config that selects a Sandbox environment (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const DIFF = "diff --git a/.open-ship/config.yml b/.open-ship/config.yml\n";

	it("gets an error in the Repo config check comment when the Instance config has no environment of that name", async () => {
		instance = await startOn({ config: withEnvironments({ ci: {} }) });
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
		instance = await startOn({ config: withEnvironments({ ci: {} }) });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 6, diff: DIFF });
		instance.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "steward:\n  mode: manual\n  environment: ci\n");
		await instance.sendPullRequest("opened", pr);
		await instance.settle();

		expect(instance.forge.comments("acme/app", 6)).toEqual([]);
	});
});

describe.each(RUNTIMES)("Sandbox environments in the Instance config (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it.each([
		["GITHUB_APP_PRIVATE_KEY", "the GitHub App private key"],
		["GITHUB_WEBHOOK_SECRET", "the webhook secret"],
		["OPEN_SHIP_SIGN_IN_KEY", "the sign-in key"],
		["SCRIPTED_API_KEY", "the API key of Credential scripted"],
	])("is refused by serve and check-config when an environment names %s", async (name, what) => {
		const options: TestInstanceOptions = {
			config: withEnvironments({ ci: { env: ["NPM_TOKEN", name] } }),
			env: { NPM_TOKEN: "t", OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" },
		};
		await expect(startOn(options)).rejects.toThrow(
			`sandbox.environments.ci.env[1]: ${name} holds ${what}; an Instance secret never enters a Sandbox`,
		);
		instance = await startOn({ ...options, boot: false });
		await expect(instance.checkConfigOutput()).rejects.toThrow(`sandbox.environments.ci.env[1]: ${name} holds ${what}`);
	});

	it("refuses an environment that names the dashboard client secret", async () => {
		await expect(
			startOn({
				config: (c) => {
					c.dashboard = { organization: "acme", client_id: "Iv1.x", client_secret_env: "DASHBOARD_SECRET" };
					c.sandbox = { backend: "local", allow_unsafe_local: true, environments: { ci: { env: ["DASHBOARD_SECRET"] } } };
				},
				env: { DASHBOARD_SECRET: "s" },
			}),
		).rejects.toThrow("sandbox.environments.ci.env[0]: DASHBOARD_SECRET holds the dashboard client secret");
	});

	it("refuses an environment that names the dashboard proxy secret", async () => {
		await expect(
			startOn({
				config: (c) => {
					c.dashboard = { sign_in: "proxy", proxy_secret_env: "OPEN_SHIP_PROXY_SECRET" };
					c.sandbox = { backend: "local", allow_unsafe_local: true, environments: { ci: { env: ["OPEN_SHIP_PROXY_SECRET"] } } };
				},
				env: { OPEN_SHIP_PROXY_SECRET: "s" },
			}),
		).rejects.toThrow("sandbox.environments.ci.env[0]: OPEN_SHIP_PROXY_SECRET holds the dashboard proxy secret");
	});

	it("refuses an unknown default environment, a variable that is not set and a network other than on or off", async () => {
		const error = await startOn({
			config: withEnvironments({ ci: { env: ["NOT_SET_ANYWHERE"], network: "sometimes" } }, { default_environment: "cii" }),
		}).catch((e: unknown) => e as Error);

		for (const issue of [
			"sandbox.default_environment: names no Sandbox environment (defined: default, ci)",
			"sandbox.environments.ci.env[0]: the environment variable NOT_SET_ANYWHERE is not set",
			"sandbox.environments.ci.network: must be one of: on, off",
		]) {
			expect((error as Error).message).toContain(issue);
		}
	});

	it("boots with only the old sandbox.image, memory and cpus keys, as the environment default", async () => {
		instance = await startOn({
			config: (c) => (c.sandbox = { backend: "local", allow_unsafe_local: true, image: "acme/builder:1", memory: "2g", cpus: 1 }),
		});
		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("Sandbox environment default (the default): image acme/builder:1, network on, no variables, no setup script");
		expect(output.stdout).toContain("Repo config key steward.sandbox_size: only the remote backend reads it; on the local backend it has no effect");
	});

	it("warns at boot that the local backend keeps the network of an environment with network: off", async () => {
		instance = await startOn({ config: withEnvironments({ ci: { network: "off" } }) });

		expect(instance.logs.join("\n")).toContain("The local backend cannot turn the network off (Sandbox environment ci)");
	});

	it("check-config lists each environment with the names of its variables, never their values", async () => {
		instance = await startOn({
			boot: false,
			config: withEnvironments(
				{ ci: { image: "acme/ci:2", env: ["NPM_TOKEN"], setup: "npm ci", network: "off" } },
				{ default_environment: "ci" },
			),
			env: { NPM_TOKEN: "canary-npm-token-9" },
		});
		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("Sandbox environment default: image node:22-bookworm, network on, no variables, no setup script");
		expect(output.stdout).toContain("Sandbox environment ci (the default): image acme/ci:2, network off, variables NPM_TOKEN, a setup script");
		expect(output.stdout).not.toContain("canary-npm-token-9");
	});
});

const dockerAvailable = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const DOCKER_IMAGE = process.env.OPEN_SHIP_TEST_DOCKER_IMAGE ?? "node:22-bookworm";

describe.each(RUNTIMES)("Sandbox environments in the Docker Sandbox (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	if (!dockerAvailable) console.warn("Docker is not available, so the Docker Sandbox environment test is skipped.");

	it.skipIf(!dockerAvailable)(
		"uses the image of the environment and has no network when the environment turns it off",
		async () => {
			instance = await startOn({
				config: (c) =>
					(c.sandbox = {
						backend: "docker",
						// The default environment has an image that does not exist: only the image of ci can start.
						image: "open-ship-test/no-such-image:0",
						default_environment: "ci",
						environments: { ci: { image: DOCKER_IMAGE, env: ["NPM_TOKEN"], network: "off", setup: "echo set up > /tmp/setup.txt" } },
					}),
				env: { NPM_TOKEN: "canary-npm-token-7" },
			});
			const pr = await failingPullRequest(instance, 7);
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", {
				command:
					"cat /tmp/setup.txt; echo \"token $NPM_TOKEN\"; node -e \"require('https').get('https://registry.npmjs.org', () => console.log('network on')).on('error', (e) => console.log('network off ' + e.code))\"",
			});
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked." });

			await instance.sendComment(pr, "@open-ship steward");
			await stewardSettled(instance, pr, 120_000);

			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false });
			expect(seen[0]!.text).toContain("set up");
			expect(seen[0]!.text).toContain("token canary-npm-token-7");
			expect(seen[0]!.text).toContain("network off");
		},
		180_000,
	);
});

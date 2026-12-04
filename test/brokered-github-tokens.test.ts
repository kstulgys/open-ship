// Brokered GitHub tokens: an Instance whose `github` section names a token broker gets installation tokens from the
// broker (the fake Control plane) and calls the GitHub API (a fake over the fake Forge) with them. It holds no App
// private key and makes no App JWT.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";
import { findingsMessage } from "./harness/scripted-models.ts";
import { type ConfigObject, type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const REPO = "acme/app";
const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const BROKER_TOKEN_ENV = "OPEN_SHIP_BROKER_TOKEN";

/** Every file in a folder and its subfolders; none when the folder does not exist, as before the first Run. */
async function filesIn(folder: string): Promise<string[]> {
	const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

describe.each(RUNTIMES)("Brokered GitHub tokens (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let controlPlane: FakeControlPlane;
	let instance: TestInstance | undefined;
	beforeEach(async () => {
		controlPlane = await FakeControlPlane.start();
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await controlPlane.stop();
	});

	/** A TestInstance whose `github` section names the fake token broker, with no app ID and no private key. */
	function start(config?: (c: ConfigObject) => void): Promise<TestInstance> {
		return startOn({
			githubApi: controlPlane,
			config: (c) => {
				c.github = { token_broker: { url: controlPlane.url, token_env: BROKER_TOKEN_ENV }, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" };
				config?.(c);
			},
			env: { [BROKER_TOKEN_ENV]: controlPlane.instanceToken, GITHUB_APP_PRIVATE_KEY: undefined },
		});
	}

	it("posts a Review through the GitHub API with a token from the broker, and holds no App private key", async () => {
		const t = (instance = await start());
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 7 });
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so sum([]) returns 1." }]);

		expect((await t.sendPullRequest("opened", pr)).status).toBe(202);
		await t.reviewCompleted(pr);

		const reviews = t.forge.reviews(REPO, 7);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]!.comments).toEqual([{ path: "src/sum.ts", line: 2, body: expect.stringContaining("returns 1") }]);
		// Each GitHub API call carried a token that the broker gave; the fake GitHub API refuses any other one, and an App JWT.
		expect(t.githubApi!.refused).toEqual([]);
		expect(t.githubApi!.calls).toBeGreaterThan(0);
		expect(t.githubApi!.unknown).toEqual([]);
		expect(controlPlane.tokenRequests[0]).toEqual({ owner: "acme", repo: "app" });
		const config = await readFile(t.configPath, "utf8");
		expect(config).not.toMatch(/private_key|app_id/);
		for (const file of await filesIn(t.dataDir)) {
			expect(await readFile(file, "latin1"), file).not.toContain("PRIVATE KEY");
		}
	});

	it("does not enter the Setup state: no setup page and no Setup token", async () => {
		const t = (instance = await start());

		expect(await (await fetch(new URL("/healthz", t.url))).json()).toEqual({ status: "ok" });
		expect((await fetch(new URL("/setup", t.url))).status).toBe(404);
		expect(await filesIn(t.dataDir)).not.toContainEqual(expect.stringMatching(/setup-token$/));
	});

	it("keeps a token that expires in two minutes for every call of a Review", async () => {
		controlPlane.tokenLifetimeMs = 120_000;
		const t = (instance = await start());
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });

		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(controlPlane.tokenRequests).toHaveLength(1);
	});

	it("gets a new token for each call when the token expires within a minute", async () => {
		controlPlane.tokenLifetimeMs = 59_000;
		const t = (instance = await start());
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 2 });

		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(controlPlane.tokenRequests.length).toBeGreaterThan(1);
		expect(t.githubApi!.refused).toEqual([]);
	});

	it.each([401, 403, 503])("logs a broker error %i, posts nothing, and works again at the next event", async (status) => {
		const t = (instance = await start());
		t.forge.setRepoConfig(REPO, { review: { trigger: "manual" } });
		t.forge.setPermission(REPO, "maintainer", "write");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 3 });
		controlPlane.refuseWith(status);

		await t.sendComment(pr, "@open-ship review");

		expect(t.logs).toContainEqual(expect.stringMatching(new RegExp(`GitHub token broker.*acme/app.*${status}`)));
		expect(t.forge.checks(REPO)).toEqual([]);
		expect(t.forge.reviews(REPO, 3)).toEqual([]);

		controlPlane.refuseWith(undefined);
		await t.sendComment(pr, "@open-ship review");
		await t.reviewCompleted(pr);
		expect(t.forge.reviews(REPO, 3)).toHaveLength(1);
	});

	it("stops a Run that the broker fails in the middle with a log line, and the next event runs it again", async () => {
		const t = (instance = await start());
		t.forge.setRepoConfig(REPO, { review: { trigger: "manual" } });
		t.forge.setPermission(REPO, "maintainer", "write");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 4 });
		// Tokens expire at once, so the post after the Lens needs a new token, and the broker fails then.
		controlPlane.tokenLifetimeMs = 59_000;
		t.lens.reply(() => {
			controlPlane.refuseWith(502);
			return findingsMessage([]);
		});

		await t.sendComment(pr, "@open-ship review");
		await t.forge.waitFor(() => t.logs.some((l) => /GitHub token broker.*acme\/app.*502/.test(l))).catch((error) => {
			throw new Error(`No broker log line in:\n${t.logs.join("\n")}`, { cause: error });
		});
		expect(t.forge.reviews(REPO, 4)).toEqual([]);

		controlPlane.refuseWith(undefined);
		await t.sendComment(pr, "@open-ship review");
		await t.reviewCompleted(pr);
		expect(t.forge.reviews(REPO, 4)).toHaveLength(1);
	});

	it("runs a Steward round that fetches and pushes over git with tokens from the broker", async () => {
		const t = (instance = await start());
		t.forge.setRepoConfig(REPO, { steward: { mode: "manual" } });
		t.forge.setPermission(REPO, "maintainer", "write");
		const pr = await t.forge.addGitPullRequest({ repo: REPO, number: 8 }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
		t.forge.addCheckFailure(REPO, pr.headSha, { name: "test", log: "expected 1 to be 0" });
		t.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		t.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		t.steward.replyWithToolCall("finish_steward", { summary: "The total started at 1. It starts at 0 now." });

		await t.sendComment(pr, "@open-ship steward");
		await t.forge.waitFor((f) => f.pushes.length === 1 && t.steward.pending === 0, 60_000).catch((error) => {
			throw new Error(`No push. Unknown routes: ${t.githubApi!.unknown.join(", ")}. Logs:\n${t.logs.join("\n")}`, { cause: error });
		});

		const commits = await t.forge.commitsSince(REPO, pr.headRef, pr.headSha);
		expect(commits).toHaveLength(1);
		expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
		expect(await t.forge.fileAt(REPO, commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
		// The fetch of the code and the push of the fix went over git with a brokered token.
		expect(t.githubApi!.gitCalls).toContainEqual(expect.stringMatching(/^POST \/git\/acme\/app\.git\/git-upload-pack$/));
		expect(t.githubApi!.gitCalls).toContainEqual(expect.stringMatching(/^POST \/git\/acme\/app\.git\/git-receive-pack$/));
		expect(t.githubApi!.refused).toEqual([]);
		expect(t.githubApi!.unknown).toEqual([]);
	}, 120_000);

	it("check-config checks that the broker answers", async () => {
		const t = (instance = await start());

		const working = await t.checkConfigOutput({ skipSandbox: true });
		expect(working.stdout).toContain(`GitHub token broker ${controlPlane.url}: working, app open-ship\n`);
		expect(working.code).toBe(0);

		controlPlane.refuseWith(401);
		const failing = await t.checkConfigOutput({ skipSandbox: true });
		expect(failing.stdout).toMatch(new RegExp(`GitHub token broker ${controlPlane.url}: failing: 401`));
		expect(failing.code).toBe(1);
	});
});

describe.each(RUNTIMES)("A token broker in the Instance config (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const broker = { url: "https://control-plane.example.com/github", token_env: BROKER_TOKEN_ENV };
	const env = { [BROKER_TOKEN_ENV]: "instance-token" };

	it("is refused with an App ID or an App private key", async () => {
		await expect(
			startOn({
				config: (c) => (c.github = { ...c.github, token_broker: broker }),
				env,
			}),
		).rejects.toThrow(/github\.app_id: must not be set with github\.token_broker[\s\S]*github\.private_key_env: must not be set with github\.token_broker/);
	});

	it("is refused when the variable of the Instance token is not set", async () => {
		await expect(
			startOn({ config: (c) => (c.github = { token_broker: broker, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" }) }),
		).rejects.toThrow(`github.token_broker.token_env: the environment variable ${BROKER_TOKEN_ENV} is not set`);
	});

	it("is refused when its URL is not an http or https URL", async () => {
		await expect(
			startOn({
				config: (c) => (c.github = { token_broker: { ...broker, url: "control-plane.example.com" }, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" }),
				env,
			}),
		).rejects.toThrow("github.token_broker.url: must be an http or https URL");
	});

	it("keeps the Instance token out of each Sandbox environment", async () => {
		await expect(
			startOn({
				config: (c) => {
					c.github = { token_broker: broker, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" };
					c.sandbox = { ...c.sandbox, environments: { ci: { env: [BROKER_TOKEN_ENV] } } };
				},
				env,
			}),
		).rejects.toThrow(
			`sandbox.environments.ci.env[0]: ${BROKER_TOKEN_ENV} holds the Instance token of the GitHub token broker; an Instance secret never enters a Sandbox`,
		);
	});
});

// The bare git mirror of each Repo on the data volume. The GitHub Forge module fetches the head branch of a pull request
// into it for each Steward round, and pushes the round's commits from it. An ended Steward session gives its space back.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitHubForge } from "../src/forge/github.ts";
import type { Forge } from "../src/forge/forge.ts";
import { git } from "../src/git/git.ts";
import { loadInstanceConfig } from "../src/instance-config/instance-config.ts";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const REPO = "acme/app";
const REPO_REF = { owner: "acme", name: "app" };
const BROKER_TOKEN_ENV = "OPEN_SHIP_BROKER_TOKEN";
const DAY = 24 * 60 * 60 * 1000;
const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/** An Instance that reaches the fake Forge through the fake GitHub API, with tokens from a fake token broker. */
function startInstance(controlPlane: FakeControlPlane, boot = true): Promise<TestInstance> {
	return startOn({
		boot,
		githubApi: controlPlane,
		config: (c) => {
			c.github = { token_broker: { url: controlPlane.url, token_env: BROKER_TOKEN_ENV }, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" };
		},
		env: { [BROKER_TOKEN_ENV]: controlPlane.instanceToken, GITHUB_APP_PRIVATE_KEY: undefined },
	});
}

/**
 * A pull request on a real git repository. Each number gets its own head branch and head commit. A Repo can hold only one
 * such pull request on `main`, so the others get a base branch of their own.
 */
function gitPullRequest(t: TestInstance, number: number, baseRef = "main"): Promise<FakePullRequest> {
	return t.forge.addGitPullRequest(
		{ repo: REPO, number, baseRef },
		{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM, [`notes/${number}.md`]: `pull request ${number}\n` } },
	);
}

/** The refs under `refs/open-ship/remote/` in a mirror. */
async function remoteRefs(mirror: string): Promise<string[]> {
	const out = await git(["for-each-ref", "--format=%(refname)", "refs/open-ship/remote/"], { cwd: mirror });
	return out.split("\n").filter(Boolean);
}

/** Whether the mirror holds the commit `sha`. */
async function holds(mirror: string, sha: string): Promise<boolean> {
	return git(["cat-file", "-e", `${sha}^{commit}`], { cwd: mirror }).then(
		() => true,
		() => false,
	);
}

async function until(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error("until: timed out");
		await pause(20);
	}
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe.each(RUNTIMES)("The git mirror of a Repo (%s)", (runtime) => {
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

	it("has no ref of the head branch after the Steward session of its pull request ends", async () => {
		const t = (instance = await startInstance(controlPlane));
		const pr = await gitPullRequest(t, 31);
		t.forge.addCheckFailure(REPO, pr.headSha, { name: "test", log: "expected 1 to be 0" });
		t.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		t.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		t.steward.replyWithToolCall("finish_steward", { summary: "The total started at 1. It starts at 0 now." });

		await t.sendComment(pr, "@open-ship steward");
		await t.forge.waitFor((f) => f.pushes.length === 1 && t.steward.pending === 0, 60_000).catch((error) => {
			throw new Error(`No push. Unknown routes: ${t.githubApi!.unknown.join(", ")}. Logs:\n${t.logs.join("\n")}`, { cause: error });
		});
		const mirror = join(t.dataDir, "forge-git", "acme", "app.git");
		expect(await remoteRefs(mirror)).toEqual([`refs/open-ship/remote/${pr.headRef}`]);

		await t.sendComment(pr, "@open-ship stop");
		await t.forge.waitFor((f) => f.comments(REPO, pr.number).some((c) => /ended the session/.test(c.body)));
		await until(async () => (await remoteRefs(mirror)).length === 0);
		expect(t.githubApi!.unknown).toEqual([]);
	}, 120_000);

	describe("garbage collection", () => {
		let forge: Forge;
		let mirror: string;
		let now: number;
		beforeEach(async () => {
			const t = (instance = await startInstance(controlPlane, false));
			const config = await loadInstanceConfig(t.configPath, t.env);
			now = Date.now();
			mirror = join(t.folder, "forge-git", "acme", "app.git");
			forge = createGitHubForge(config.github, { gitDir: join(t.folder, "forge-git"), tempDir: join(t.folder, "tmp"), now: () => now });
		});

		it("removes the commits of a released branch, at most once a day", async () => {
			const t = instance!;
			const [a, b, c] = [await gitPullRequest(t, 41, "base-41"), await gitPullRequest(t, 42, "base-42"), await gitPullRequest(t, 43, "base-43")];
			for (const pr of [a, b, c]) await forge.exportBranch(REPO_REF, pr.headRef, pr.headSha);

			await forge.releaseBranch(REPO_REF, a.headRef);
			expect(await remoteRefs(mirror)).toEqual([`refs/open-ship/remote/${b.headRef}`, `refs/open-ship/remote/${c.headRef}`]);
			expect(await holds(mirror, a.headSha)).toBe(false);
			expect(await holds(mirror, b.headSha)).toBe(true);

			// A second session end on the same day deletes the ref and leaves the commits for the next gc.
			await forge.releaseBranch(REPO_REF, b.headRef);
			expect(await remoteRefs(mirror)).toEqual([`refs/open-ship/remote/${c.headRef}`]);
			expect(await holds(mirror, b.headSha)).toBe(true);

			now += DAY;
			await forge.releaseBranch(REPO_REF, c.headRef);
			expect(await remoteRefs(mirror)).toEqual([]);
			expect(await holds(mirror, b.headSha)).toBe(false);
			expect(await holds(mirror, c.headSha)).toBe(false);
			// A branch with no ref, or a Repo with no mirror, is no error.
			await forge.releaseBranch(REPO_REF, "feature-none");
			await forge.releaseBranch({ owner: "acme", name: "other" }, "feature-none");
		});

		it("does not start while a round of the same Repo uses the mirror, and a round that starts during it waits with no request to GitHub", async () => {
			const t = instance!;
			const api = t.githubApi!;
			const [a, b, c] = [await gitPullRequest(t, 51, "base-51"), await gitPullRequest(t, 52, "base-52"), await gitPullRequest(t, 53, "base-53")];
			for (const pr of [b, c]) await forge.exportBranch(REPO_REF, pr.headRef, pr.headSha);
			const order: string[] = [];

			const go = api.holdGit();
			const calls = api.gitCalls.length;
			// Each entry carries the number of git calls that the fake GitHub API had at that time.
			const roundA = forge.exportBranch(REPO_REF, a.headRef, a.headSha).then(() => order.push(`round a ${api.gitCalls.length}`));
			await until(() => api.gitCalls.length > calls);
			const gc = forge.releaseBranch(REPO_REF, c.headRef).then(() => order.push(`gc ${api.gitCalls.length}`));
			await pause(300);
			expect(order).toEqual([]);

			const afterA = api.gitCalls.length;
			const apiCallsAfterA = api.calls;
			const roundB = forge.exportBranch(REPO_REF, b.headRef, b.headSha).then(() => order.push("round b"));
			// Round b waits: it sends no git call, and no API call for its git credentials, while round a holds the mirror
			// and the gc waits for it.
			await pause(300);
			expect(api.gitCalls.length).toBe(afterA);
			expect(api.calls).toBe(apiCallsAfterA);

			go();
			await Promise.all([roundA, gc, roundB]);
			// Round a ended, then the gc, and round b sent its first git call only after the gc.
			const atEnd = Number(order[0]!.split(" ")[2]);
			expect(order).toEqual([`round a ${atEnd}`, `gc ${atEnd}`, "round b"]);
			expect(api.gitCalls.length).toBeGreaterThan(atEnd);
			expect(await holds(mirror, c.headSha)).toBe(false);
			expect(await holds(mirror, a.headSha)).toBe(true);
			expect(await holds(mirror, b.headSha)).toBe(true);
		});
	});
});

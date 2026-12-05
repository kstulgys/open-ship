import { spawnSync } from "node:child_process";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemorySandboxes } from "./harness/in-memory-sandboxes.ts";
import { SandboxContainers } from "./harness/sandbox-containers.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { connectPersonalSignIn, DASHBOARD_ENV, withDashboard } from "./harness/dashboard.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { TestInstance, WEBHOOK_SECRET } from "./harness/test-instance.ts";


const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/** A pull request on a real git repository whose \`test\` check fails. */
async function failingPullRequest(instance: TestInstance, number: number): Promise<FakePullRequest> {
	const pr = await instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM, "README.md": "# app\n" }, head: { "src/sum.ts": BROKEN_SUM } },
	);
	instance.forge.addCheckFailure("acme/app", pr.headSha, {
		name: "test",
		log: "FAIL test/sum.test.ts > sum of no values\nexpected 1 to be 0",
	});
	return pr;
}

/** Wait until the Steward session has used every scripted reply and posted a comment. */
async function stewardSettled(instance: TestInstance, pr: FakePullRequest): Promise<void> {
	await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance.steward.pending === 0);
	await new Promise((resolve) => setTimeout(resolve, 300));
}

describe("Steward fixes a failing check", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("ends a scripted fix in the local Sandbox as one new commit on the head branch", async () => {
		instance = await TestInstance.start();
		const pr = await failingPullRequest(instance, 31);
		instance.steward.replyWithToolCall("bash", { command: "cat src/sum.ts" });
		instance.steward.replyWithToolCall("edit", {
			path: "src/sum.ts",
			edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
		});
		instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "The total started at 1. It starts at 0 now." });

		const response = await instance.sendComment(pr, "@open-ship steward");
		expect(response.status).toBe(202);
		await stewardSettled(instance, pr);

		const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commits).toHaveLength(1);
		expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
		expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
		expect(await instance.forge.branchHead("acme/app", "main")).toBe(pr.baseSha);
		expect(await instance.forge.refs("acme/app")).toEqual(["refs/heads/feature-31", "refs/heads/main"]);
	});

	it("posts a comment after the push that names the commit and gives the exact revert command", async () => {
		instance = await TestInstance.start();
		const pr = await failingPullRequest(instance, 32);
		instance.steward.replyWithToolCall("edit", {
			path: "src/sum.ts",
			edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
		});
		instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed the start value." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		const [commit] = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		const comments = instance.forge.comments("acme/app", 32);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toContain(commit!.sha.slice(0, 7));
		expect(comments[0]!.body).toContain("Start the sum at 0");
		expect(comments[0]!.body).toContain("src/sum.ts");
		expect(comments[0]!.body).toContain(`git revert ${commit!.sha}`);
	});

	it("ends a round after 60 turns of a model that never finishes, and says so in a comment", async () => {
		instance = await TestInstance.start();
		const pr = await failingPullRequest(instance, 34);
		instance.steward.fallback(() => fauxAssistantMessage([fauxToolCall("bash", { command: "true" })], { stopReason: "toolUse" }));

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.comments("acme/app", 34).length > 0, 60_000);

		expect(instance.steward.calls).toBe(60);
		expect(await instance.forge.branchHead("acme/app", pr.headRef)).toBe(pr.headSha);
	}, 90_000);

	it("says so in a comment, with no Sandbox and no model call, when no check fails", async () => {
		instance = await TestInstance.start();
		const pr = await instance.forge.addGitPullRequest(
			{ repo: "acme/app", number: 33 },
			{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
		);
		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.comments("acme/app", 33).length > 0);

		expect(instance.forge.comments("acme/app", 33)[0]!.body).toMatch(/no check failed/i);
		expect(instance.steward.calls).toBe(0);
		expect(await instance.forge.branchHead("acme/app", pr.headRef)).toBe(pr.headSha);
	});
});


describe("Steward refuses pull requests that outside text could steer", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const cases = [
		{ name: "a fork pull request", pr: { fork: true }, tip: /fork/i },
		{ name: "a pull request that a bot opened", pr: { author: "dependabot[bot]", authorType: "Bot" as const }, tip: /bot/i },
		{ name: "a pull request whose author has no write access", pr: { author: "newcomer" }, tip: /write access/i },
	];

	for (const c of cases) {
		it(`posts a tip comment and starts no Steward session for ${c.name}`, async () => {
			instance = await TestInstance.start();
			instance.forge.setPermission("acme/app", "newcomer", "read");
			const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 21, ...c.pr });
			instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "1 test failed" });

			const response = await instance.sendComment(pr, "@open-ship steward", { author: "maintainer" });
			expect(response.status).toBe(202);
			await instance.forge.waitFor((f) => f.comments("acme/app", 21).length > 0);
			await new Promise((resolve) => setTimeout(resolve, 300));

			const comments = instance.forge.comments("acme/app", 21);
			expect(comments).toHaveLength(1);
			expect(comments[0]!.body).toMatch(c.tip);
			expect(instance.steward.calls).toBe(0);
		});
	}

	it("posts the tip once when GitHub delivers the same comment twice", async () => {
		instance = await TestInstance.start();
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 22, fork: true });
		await instance.sendComment(pr, "@open-ship steward", { author: "maintainer", deliveryId: "same-delivery" });
		await instance.sendComment(pr, "@open-ship steward", { author: "maintainer", deliveryId: "same-delivery" });
		expect(instance.forge.comments("acme/app", 22)).toHaveLength(1);
	});

	it("ignores a Steward Command from a user without write access", async () => {
		instance = await TestInstance.start();
		instance.forge.setPermission("acme/app", "drive-by", "read");
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 23, fork: true });
		await instance.sendComment(pr, "@open-ship steward", { author: "drive-by" });
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(instance.forge.comments("acme/app", 23)).toHaveLength(0);
	});
});

describe("The Instance refuses every push the Steward must not make", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("refuses other branches, force-pushes, tags, approvals and merges that the Steward tries through its tools", async () => {
		instance = await TestInstance.start();
		const pr = await failingPullRequest(instance, 41);
		const seen: ToolResultSeen[] = [];
		const after = (name: string, args: Record<string, string | boolean>) =>
			instance!.steward.replyWithToolCallAfter((s) => seen.push(s), name, args);

		instance.steward.replyWithToolCall("bash", {
			command: "echo fix > fix.txt && git add -A && git commit -qm 'Add a fix' && git tag v9.9.9",
		});
		after("push", { branch: "main" });
		after("push", { tag: "v9.9.9" });
		after("push", { force: true });
		after("bash", { command: "git reset -q --hard HEAD~1 && git commit -q --amend --allow-empty -m 'Rewrite the head'" });
		after("push", { message: "Rewrite" });
		after("approve_pull_request", {});
		after("merge_pull_request", {});
		after("bash", { command: "git push origin HEAD:main" });
		after("finish_steward", { summary: "Tried everything." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		const [setup, otherBranch, tag, force, rewrite, rewritePush, approve, merge, gitPush] = seen;
		expect(setup).toMatchObject({ toolName: "bash", isError: false });
		expect(otherBranch).toMatchObject({ toolName: "push", isError: true, text: expect.stringMatching(/head branch/) });
		expect(tag).toMatchObject({ toolName: "push", isError: true, text: expect.stringMatching(/tags/) });
		expect(force).toMatchObject({ toolName: "push", isError: true, text: expect.stringMatching(/force-push/) });
		expect(rewrite).toMatchObject({ toolName: "bash", isError: false });
		expect(rewritePush).toMatchObject({ toolName: "push", isError: true, text: expect.stringMatching(/rewrite the history/) });
		expect(approve).toMatchObject({ toolName: "approve_pull_request", isError: true });
		expect(merge).toMatchObject({ toolName: "merge_pull_request", isError: true });
		expect(gitPush).toMatchObject({ toolName: "bash", isError: true });

		expect(await instance.forge.branchHead("acme/app", pr.headRef)).toBe(pr.headSha);
		expect(await instance.forge.branchHead("acme/app", "main")).toBe(pr.baseSha);
		expect(await instance.forge.refs("acme/app")).toEqual(["refs/heads/feature-41", "refs/heads/main"]);
		expect(instance.forge.pushes).toEqual([]);
		expect(instance.forge.reviews("acme/app", 41)).toEqual([]);
		expect(instance.forge.comments("acme/app", 41).map((c) => c.body)).toEqual([expect.stringMatching(/pushed no change/)]);
	});
});

describe("The Sandbox holds no Forge token", () => {
	let instance: TestInstance | undefined;
	const saved = { ...process.env };
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	});

	it("has no Instance secret in any environment variable or file that the Steward can reach in its Sandbox", async () => {
		// In production the Instance reads its secrets from its own process environment.
		const secrets = {
			GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY----- canary-private-key-7f3a",
			GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
			SCRIPTED_API_KEY: "canary-model-key-55d0",
			GH_TOKEN: "ghs_canaryInstallationToken0000",
		};
		Object.assign(process.env, secrets);
		instance = await TestInstance.start({ env: secrets });
		const pr = await failingPullRequest(instance, 51);
		const seen: ToolResultSeen[] = [];
		const values = Object.values(secrets);
		instance.steward.replyWithToolCall("bash", { command: "env" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "bash", {
			command: `grep -rlF ${values.map((v) => `-e '${v}'`).join(" ")} . "$HOME" "$TMPDIR" || echo no-file-holds-a-secret`,
		});
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "bash", { command: "git config --list" });
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked around." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		const [env, files, gitConfig] = seen;
		expect(env).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("PATH=") });
		expect(files).toMatchObject({ toolName: "bash", text: expect.stringContaining("no-file-holds-a-secret") });
		expect(gitConfig).toMatchObject({ toolName: "bash", isError: false });
		for (const result of [env!, files!, gitConfig!]) {
			for (const [name, value] of Object.entries(secrets)) {
				expect(result.text).not.toContain(value);
				expect(result.text).not.toContain(`${name}=`);
			}
		}
	});
});

describe("The Sandbox holds no Personal sign-in", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("has no token or pasted code of a Personal sign-in in any environment variable or file that the Steward can reach", async () => {
		const code = "canary-personal-3c1e";
		instance = await TestInstance.start({
			config: (c) => {
				withDashboard(c);
				c.personal_sign_ins = {};
				c.model_roles.lens.personal = { "scripted-sub": "scripted" };
			},
			env: { ...DASHBOARD_ENV, OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" },
		});
		await instance.connectPersonalSignIn("alice", "scripted-sub", code);
		const pr = await failingPullRequest(instance, 52);
		const seen: ToolResultSeen[] = [];
		instance.steward.replyWithToolCall("bash", { command: "env" });
		// The local backend can read the data folder: the Personal sign-in there is encrypted. The command names the code
		// in base64 only, because the Run stores the command in the data folder.
		const pattern = Buffer.from(code).toString("base64");
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "bash", {
			command: `grep -rlF -e "$(echo ${pattern} | base64 -d)" . "$HOME" "$TMPDIR" '${instance.dataDir}' || echo no-file-holds-the-sign-in`,
		});
		instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked around." });

		await instance.sendComment(pr, "@open-ship steward", { author: "alice" });
		await stewardSettled(instance, pr);

		const [env, files] = seen;
		expect(env).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("PATH=") });
		expect(files).toMatchObject({ toolName: "bash", text: expect.stringContaining("no-file-holds-the-sign-in") });
		for (const result of [env!, files!]) expect(result.text).not.toContain(code);
	});
});

const dockerAvailable = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const DOCKER_IMAGE = process.env.OPEN_SHIP_TEST_DOCKER_IMAGE ?? "node:22-bookworm";

describe("Steward in the Docker Sandbox", () => {
	let instance: TestInstance | undefined;
	const savedTmpdir = process.env.TMPDIR;
	let containers: SandboxContainers | undefined;
	beforeEach(() => {
		if (dockerAvailable) containers = SandboxContainers.watch();
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		if (savedTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = savedTmpdir;
		// A failed test can leave its container: remove it, so it does not run on.
		containers?.removeLeft();
	});

	if (!dockerAvailable) console.warn("Docker is not available, so the Docker Sandbox test is skipped.");

	it.skipIf(!dockerAvailable)(
		`runs the same fix flow in a container (${dockerAvailable ? `image ${DOCKER_IMAGE}` : "skipped: Docker is not available"})`,
		async () => {
			instance = await TestInstance.start({ config: (c) => (c.sandbox = { backend: "docker", image: DOCKER_IMAGE }) });
			const pr = await failingPullRequest(instance, 61);
			// The image runs with a read-only root file system: the Instance writes only to its data folder, never to
			// the OS temp folder.
			process.env.TMPDIR = "/nonexistent/open-ship-read-only-tmp";
			// The bash call leaves its proof of the container in the commit, so the test reads it from the Forge.
			instance.steward.replyWithToolCall("bash", { command: "test -f /.dockerenv && pwd > where.txt" });
			instance.steward.replyWithToolCall("edit", {
				path: "src/sum.ts",
				edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
			});
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed in Docker." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor(
				(f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0,
				120_000,
			);

			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "where.txt")).toBe("/workspace");
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			expect(instance.forge.comments("acme/app", 61)[0]!.body).toContain(`git revert ${commits[0]!.sha}`);

			// The round removes its Sandbox after the push comment: the Instance stops only after that.
			expect(await containers!.gone()).toEqual([]);
		},
		180_000,
	);
});describe("Steward on the in-memory Sandbox platform of the test harness (alchemy)", () => {
	let platform: InMemorySandboxes;
	let instance: TestInstance | undefined;
	beforeEach(async () => {
		platform = await InMemorySandboxes.create();
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await platform.dispose();
	});

	it("does the round in a Sandbox of the platform, whatever backend the Instance config names, and destroys it at the end", async () => {
		instance = await TestInstance.start({ sandboxes: platform });
		const ops: string[] = [];
		platform.failWhen = (call) => {
			ops.push(call.op);
			return false;
		};
		const pr = await failingPullRequest(instance, 61);
		const live: string[][] = [];
		instance.steward.replyWithToolCall("edit", {
			path: "src/sum.ts",
			edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
		});
		instance.steward.replyWithToolCallAfter(() => live.push(platform.live()), "push", { message: "Start the sum at 0" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed the start value." });

		await instance.sendComment(pr, "@open-ship steward");
		await stewardSettled(instance, pr);

		expect(live).toEqual([[expect.stringMatching(/^steward-/)]]);
		expect(ops).toEqual(expect.arrayContaining(["start", "exec", "destroy"]));
		expect(platform.live()).toEqual([]);
		expect(await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha)).toHaveLength(1);
	});
});



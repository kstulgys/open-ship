// The round workspace of a Steward round, on the local Sandbox backend with real git and the standalone fake Forge. No
// TestInstance and no model script: each case does what a round does and reads what a caller sees, such as the result
// of the checked import and the Sandboxes left on the backend.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SandboxEnvironment } from "../src/instance-config/instance-config.ts";
import { createSandboxBackend, type Sandbox, type SandboxBackend } from "../src/sandbox/sandbox.ts";
import { createRoundWorkspaces, type RoundWorkspaces } from "../src/steward/round-workspace.ts";
import { FakeForge, type FakePullRequest } from "./harness/fake-forge.ts";
import { environment, sandboxSettings } from "./sandbox-drivers/driver-case.ts";

const REPO = { owner: "acme", name: "app" };

describe("Round workspace", () => {
	let dataDir: string;
	let forge: FakeForge;
	let backend: SandboxBackend;
	let workspaces: RoundWorkspaces;
	let number = 0;

	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "open-ship-round-workspace-"));
		forge = new FakeForge();
		backend = createSandboxBackend(sandboxSettings("local"), dataDir);
		workspaces = createRoundWorkspaces({ sandboxes: backend, forge, dataDir });
	});
	afterEach(async () => {
		await forge.dispose();
		await rm(dataDir, { recursive: true, force: true });
	});

	/** A pull request that changes `a.txt` to `b`, and its round workspace, made. */
	async function made(
		id = "steward-round",
		env: SandboxEnvironment = environment(),
	): Promise<{ pr: FakePullRequest; head: { ref: string; sha: string }; sandbox: Sandbox }> {
		number += 1;
		const pr = await forge.addGitPullRequest({ repo: "acme/app", number }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
		const head = { ref: pr.headRef, sha: pr.headSha };
		await workspaces.open(id, env).make(REPO, head);
		const sandbox = (await backend.open(id, env))!;
		return { pr, head, sandbox };
	}

	async function sh(sandbox: Sandbox, script: string): Promise<string> {
		const r = await sandbox.run(["sh", "-c", script]);
		if (r.exitCode !== 0) throw new Error(`${script} failed: ${r.stderr}`);
		return r.stdout.trim();
	}

	it("gives the new commits on top of the head branch, with their merge flag and the changed files", async () => {
		const { head, sandbox } = await made();
		await sh(sandbox, "git commit -q --allow-empty -m First");
		await sh(sandbox, "printf 'c\\nd\\n' > a.txt && echo new > n.txt");

		const result = await workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: head.sha, message: "Change a", conflictFiles: [] });

		const newSha = await sandbox.head();
		const first = await sh(sandbox, "git rev-parse HEAD~1");
		expect(result).toMatchObject({
			kind: "commits",
			newSha,
			commits: [
				{ sha: newSha, subject: "Change a", merge: false },
				{ sha: first, subject: "First", merge: false },
			],
			files: [
				{ path: "a.txt", added: 2, removed: 1 },
				{ path: "n.txt", added: 1, removed: 0 },
			],
		});
		expect(result.kind === "commits" && result.bundle.length > 0).toBe(true);
	});
});

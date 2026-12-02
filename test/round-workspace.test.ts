// The round workspace of a Steward round, on the local Sandbox backend with real git and the standalone fake Forge. No
// TestInstance and no model script: each case does what a round does and reads what a caller sees, such as the result
// of the checked import and the Sandboxes left on the backend.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Forge } from "../src/forge/forge.ts";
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
		workspaces = createRoundWorkspaces({ sandboxes: backend, forge: branchExport(forge), dataDir });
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

	it("lists only the first-parent commits after a merge of the base branch", async () => {
		const { pr, head, sandbox } = await made();
		const baseSha = await forge.commitToBranch("acme/app", pr.baseRef, { "m.txt": "m\n" }, "Base moves");
		await sandbox.fetch(await forge.exportBranch(REPO, pr.baseRef, baseSha));
		await sh(sandbox, `git merge -q --no-ff -m Merge ${baseSha}`);

		const result = await workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: head.sha, message: "Unused", conflictFiles: [] });

		expect(result).toMatchObject({
			kind: "commits",
			commits: [{ sha: await sandbox.head(), subject: "Merge", merge: true }],
			files: [{ path: "m.txt", added: 1, removed: 0 }],
		});
	});

	it("gives nothing when nothing changed", async () => {
		const { head } = await made();

		const result = await workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: head.sha, message: "Nothing", conflictFiles: [] });

		expect(result).toEqual({ kind: "nothing" });
	});

	it("gives nothing when the changes make no new commit", async () => {
		const { head, sandbox } = await made();
		await sh(sandbox, "echo c > a.txt && git commit -qam Change && git reset -q --hard HEAD~1");

		const result = await workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: head.sha, message: "Nothing", conflictFiles: [] });

		expect(result).toEqual({ kind: "nothing" });
	});

	it("refuses a rewritten head branch as a force-push", async () => {
		const { head, sandbox } = await made();
		await sh(sandbox, "git reset -q --hard HEAD~1 && echo c > a.txt");

		const result = await workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: head.sha, message: "Rewrite", conflictFiles: [] });

		expect(result).toEqual({
			kind: "refused",
			reason: "force-push",
			message: `Refused: this push would rewrite the history of \`${head.ref}\` (a force-push). Make new commits on top of ${head.sha} instead.`,
		});
	});

	it("refuses a bundle whose base the host mirror does not have", async () => {
		const { head, sandbox } = await made();
		await sh(sandbox, "git commit -q --allow-empty -m 'Only in the Sandbox'");
		const base = await sandbox.head();
		await sh(sandbox, "echo c > a.txt");

		const result = await workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: base, message: "Change", conflictFiles: [] });

		expect(result).toEqual({ kind: "refused", reason: "not-on-top", message: "Refused: the commits are not on top of the pull request head branch." });
	});

	it("refuses markers that the Sandbox check finds, and makes no commit", async () => {
		const { head, sandbox } = await made();
		await sh(sandbox, "printf '<<<<<<< ours\\nb\\n=======\\nc\\n>>>>>>> theirs\\n' > a.txt");

		const result = await workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: head.sha, message: "Markers", conflictFiles: ["a.txt"] });

		expect(result).toEqual({
			kind: "refused",
			reason: "markers-left",
			message: "Refused: conflict markers are left in a.txt. Resolve each conflict and remove every marker, then call push again. Nothing was pushed.",
		});
		expect(await sandbox.head()).toBe(head.sha);
	});

	it("refuses markers on the host when the Sandbox says that there are none", async () => {
		const lying = lyingAboutMarkers(backend);
		workspaces = createRoundWorkspaces({ sandboxes: lying, forge: branchExport(forge), dataDir });
		const { head, sandbox } = await made();
		await sh(sandbox, "printf '<<<<<<< ours\\nb\\n=======\\nc\\n>>>>>>> theirs\\n' > a.txt");

		const result = await workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: head.sha, message: "Markers", conflictFiles: ["a.txt"] });

		expect(result).toEqual({
			kind: "refused",
			reason: "markers-left",
			message: "Refused: conflict markers are left in a.txt. Resolve each conflict and remove every marker, then call push again. Nothing was pushed.",
		});
		expect(await sandbox.head()).not.toBe(head.sha);
	});

	it("throws when the Sandbox is gone", async () => {
		const { head } = await made();
		await backend.destroy("steward-round");

		await expect(
			workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: head.sha, message: "Gone", conflictFiles: [] }),
		).rejects.toThrow("The Sandbox is gone. Nothing was pushed.");
	});

	it("keeps a full workspace when it is made again", async () => {
		const { head, sandbox } = await made();
		await sh(sandbox, "echo kept > kept.txt");

		await workspaces.open("steward-round", environment()).make(REPO, head);

		expect(await sh(sandbox, "cat kept.txt")).toBe("kept");
		expect(await backend.open("steward-round", environment())).toBeDefined();
	});

	it("makes a lost Sandbox again at the head commit", async () => {
		const { head } = await made();
		await backend.destroy("steward-round");

		await workspaces.open("steward-round", environment()).make(REPO, head);

		const sandbox = await backend.open("steward-round", environment());
		expect(await sandbox?.head()).toBe(head.sha);
	});

	it("makes a lost host mirror again, so the checked import works", async () => {
		const { head, sandbox } = await made();
		await rm(join(dataDir, "steward"), { recursive: true, force: true });

		await workspaces.open("steward-round", environment()).make(REPO, head);
		await sh(sandbox, "echo c > a.txt");
		const result = await workspaces.open("steward-round", environment()).checkedImport({ headRef: head.ref, headSha: head.sha, message: "Change a", conflictFiles: [] });

		expect(result).toMatchObject({ kind: "commits", files: [{ path: "a.txt", added: 1, removed: 1 }] });
	});

	it("creates the Sandbox with the Sandbox size it is given", async () => {
		const sizes: unknown[] = [];
		const sizing = wrap(backend, { create: (spec) => (sizes.push(spec.size), backend.create(spec)) });
		workspaces = createRoundWorkspaces({ sandboxes: sizing, forge: branchExport(forge), dataDir });
		number += 1;
		const pr = await forge.addGitPullRequest({ repo: "acme/app", number }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });

		await workspaces.open("steward-small", environment()).make(REPO, { ref: pr.headRef, sha: pr.headSha }, "small");

		expect(sizes).toEqual(["small"]);
	});

	it("removes the Sandbox and the host mirror", async () => {
		await made();

		await workspaces.remove("steward-round");

		expect(await backend.open("steward-round", environment())).toBeUndefined();
		expect(await hostMirrors()).toEqual([]);
	});

	it("removes the host mirror also when the destroy fails", async () => {
		await made();
		const failing = wrap(backend, { destroy: () => Promise.reject(new Error("destroy failed")) });
		workspaces = createRoundWorkspaces({ sandboxes: failing, forge: branchExport(forge), dataDir });

		await expect(workspaces.remove("steward-round")).rejects.toThrow("destroy failed");

		expect(await hostMirrors()).toEqual([]);
	});

	/** The host mirrors in the steward folder of the data folder. */
	async function hostMirrors(): Promise<string[]> {
		return readdir(join(dataDir, "steward")).catch(() => []);
	}
});

/** The Sandbox backend with some of its operations replaced. */
function wrap(backend: SandboxBackend, replaced: Partial<Pick<SandboxBackend, "create" | "open" | "destroy">>): SandboxBackend {
	return {
		kind: backend.kind,
		create: (spec) => backend.create(spec),
		open: (id, env) => backend.open(id, env),
		destroy: (id) => backend.destroy(id),
		check: (env) => backend.check(env),
		...replaced,
	};
}

/** The Sandbox backend, with Sandboxes whose `git grep` finds nothing: a Sandbox that lies about conflict markers. */
function lyingAboutMarkers(backend: SandboxBackend): SandboxBackend {
	const lie = (sandbox: Sandbox): Sandbox => ({
		...sandbox,
		run: (argv) => (argv[0] === "git" && argv[1] === "grep" ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "" }) : sandbox.run(argv)),
	});
	return wrap(backend, {
		create: async (spec) => lie(await backend.create(spec)),
		open: async (id, env) => {
			const sandbox = await backend.open(id, env);
			return sandbox && lie(sandbox);
		},
	});
}

/** Only the branch export of the fake Forge: the round workspace gets no other Forge operation (ADR 0003). */
function branchExport(forge: FakeForge): Pick<Forge, "exportBranch"> {
	return { exportBranch: (repo, branch, sha) => forge.exportBranch(repo, branch, sha) };
}

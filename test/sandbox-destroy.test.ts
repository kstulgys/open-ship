// Open with an environment, and destroy by id, on the local Sandbox backend. The Sandbox lifecycle suite
// (test/sandbox-lifecycle.test.ts) runs destroy by id on every driver that has a fake; the docker Sandbox backend's
// own cases are in test/docker-backend.test.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandboxBackend } from "../src/sandbox/sandbox.ts";
import { exists } from "../src/shared/files.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { sandboxSettings } from "./sandbox-drivers/driver-case.ts";

describe("local Sandbox backend destroy by id", () => {
	let dataDir: string;
	let forge: FakeForge;
	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "open-ship-local-"));
		forge = new FakeForge();
	});
	afterEach(async () => {
		await forge.dispose();
		await rm(dataDir, { recursive: true, force: true });
	});

	it("removes the folder of the Sandbox, and does nothing when the Sandbox does not exist", async () => {
		const pr = await forge.addGitPullRequest({ repo: "acme/app", number: 1 }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
		const bundle = await forge.exportBranch({ owner: "acme", name: "app" }, pr.headRef, pr.headSha);
		await createSandboxBackend(sandboxSettings("local"), dataDir).create({ id: "steward-local", bundle, branch: pr.headRef, sha: pr.headSha, environment: sandboxSettings("local").environments.get("default")! });
		const backend = createSandboxBackend(sandboxSettings("local"), dataDir);

		await backend.destroy("steward-local");
		expect(await exists(join(dataDir, "sandboxes", "steward-local"))).toBe(false);
		expect(await backend.open("steward-local", sandboxSettings("local").environments.get("default")!)).toBeUndefined();

		await backend.destroy("steward-local");
	});

	it("opens a Sandbox after a restart with the environment that the caller gives, also when the Instance config has no environment of that name", async () => {
		const pr = await forge.addGitPullRequest({ repo: "acme/app", number: 2 }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
		const bundle = await forge.exportBranch({ owner: "acme", name: "app" }, pr.headRef, pr.headSha);
		const repoDefined = { name: "repo.0123456789abcdef", image: "", template: "", setup: undefined, env: { ROUND_SECRET: "canary-round-2" }, network: "on" as const };
		await createSandboxBackend(sandboxSettings("local"), dataDir).create({ id: "steward-given", bundle, branch: pr.headRef, sha: pr.headSha, environment: repoDefined });

		// After a restart: the Instance config has only `default`.
		const sandbox = await createSandboxBackend(sandboxSettings("local"), dataDir).open("steward-given", repoDefined);

		expect(sandbox?.environment.name).toBe("repo.0123456789abcdef");
		expect((await sandbox!.run(["sh", "-c", 'printf "%s" "$ROUND_SECRET"'])).stdout).toBe("canary-round-2");
		await createSandboxBackend(sandboxSettings("local"), dataDir).destroy("steward-given");
		expect(await createSandboxBackend(sandboxSettings("local"), dataDir).open("steward-given", repoDefined)).toBeUndefined();
	});
});

// The docker Sandbox backend on the fake docker CLI: what the Sandbox lifecycle suite does not cover, the container
// itself. The paths in a container stay where docker images and docs expect them.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandboxBackend } from "../src/sandbox/sandbox.ts";
import type { SandboxSpec } from "../src/sandbox/sandbox.ts";
import { FakeDocker } from "./harness/fake-docker.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { environment, sandboxSettings } from "./sandbox-drivers/driver-case.ts";

describe("docker Sandbox backend (fake docker CLI)", () => {
	let docker: FakeDocker;
	let forge: FakeForge;
	beforeEach(async () => {
		docker = await FakeDocker.create();
		forge = new FakeForge();
	});
	afterEach(async () => {
		await forge.dispose();
		await docker.dispose();
	});

	const backend = () => docker.onPath(() => createSandboxBackend(sandboxSettings("docker"), docker.dataDir));

	async function spec(id: string): Promise<SandboxSpec> {
		const pr = await forge.addGitPullRequest({ repo: "acme/app", number: 1 }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
		const bundle = await forge.exportBranch({ owner: "acme", name: "app" }, pr.headRef, pr.headSha);
		return { id, bundle, branch: pr.headRef, sha: pr.headSha, environment: environment() };
	}

	it("keeps the workspace at /workspace, the daemon in /usr/local/bin and the ready marker at the root", async () => {
		const sandbox = await backend().create(await spec("steward-paths"));

		const r = await sandbox.run(["sh", "-c", "pwd; test -x /usr/local/bin/pi-env && echo daemon; cat /.open-ship-ready"]);

		expect(r.stdout).toBe("/workspace\ndaemon\ndefault\n");
		expect(sandbox.target).toMatchObject({ kind: "daemon", id: "sandbox:docker:steward-paths", cwd: "/workspace" });
		expect(sandbox.target.kind === "daemon" && sandbox.target.command.slice(-6)).toEqual([
			"exec",
			"-i",
			"-w",
			"/workspace",
			"open-ship-steward-paths",
			"/usr/local/bin/pi-env",
		]);
		expect(await docker.labels("steward-paths")).toEqual({ "open-ship.sandbox": "1" });
	});

	it("starts a stopped container again when the Sandbox opens after a restart of the Docker host", async () => {
		const s = await spec("steward-stopped");
		await backend().create(s);
		await docker.stop("steward-stopped");

		const opened = await backend().open("steward-stopped", s.environment);

		expect(await opened?.head()).toBe(s.sha);
		expect(await docker.running("steward-stopped")).toBe(true);
	});

	it("removes the container when a step of create fails", async () => {
		const s = { ...(await spec("steward-broken")), bundle: new TextEncoder().encode("not a git bundle\n") };

		await expect(backend().create(s)).rejects.toThrow(/git fetch .* failed in the Sandbox/);

		expect(await docker.live()).toEqual([]);
	});

	it("fails a destroy with the error of docker when the Docker daemon cannot be reached", async () => {
		await backend().create(await spec("steward-down"));
		docker.stopDaemon();

		await expect(backend().destroy("steward-down")).rejects.toThrow("docker rm failed: Cannot connect to the Docker daemon");
	});
});

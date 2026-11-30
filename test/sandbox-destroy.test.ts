// Open with an environment, and destroy by id, on the local and docker Sandbox backends. The docker backend runs a fake docker CLI that is first on
// PATH, so the test needs no Docker daemon. The tests with a real Docker daemon are in test/steward.test.ts and
// test/sandbox-environments.test.ts.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SandboxSettings } from "../src/instance-config/instance-config.ts";
import { createSandboxBackend } from "../src/sandbox/sandbox.ts";
import { exists } from "../src/shared/files.ts";
import { FakeForge } from "./harness/fake-forge.ts";

function settings(backend: "local" | "docker"): SandboxSettings {
	return {
		backend,
		allowUnsafeLocal: backend === "local",
		environments: new Map([["default", { name: "default", image: "debian:12", template: "", setup: undefined, env: {}, network: "on" }]]),
		defaultEnvironment: "default",
		repoEnvironments: false,
		repoSecrets: {},
		memory: undefined,
		cpus: undefined,
		dockerHost: undefined,
		e2b: undefined,
		sprites: undefined,
		remote: undefined,
	};
}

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
		await createSandboxBackend(settings("local"), dataDir).create({ id: "steward-local", bundle, branch: pr.headRef, sha: pr.headSha, environment: settings("local").environments.get("default")! });
		const backend = createSandboxBackend(settings("local"), dataDir);

		await backend.destroy("steward-local");
		expect(await exists(join(dataDir, "sandboxes", "steward-local"))).toBe(false);
		expect(await backend.open("steward-local", settings("local").environments.get("default")!)).toBeUndefined();

		await backend.destroy("steward-local");
	});

	it("opens a Sandbox after a restart with the environment that the caller gives, also when the Instance config has no environment of that name", async () => {
		const pr = await forge.addGitPullRequest({ repo: "acme/app", number: 2 }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
		const bundle = await forge.exportBranch({ owner: "acme", name: "app" }, pr.headRef, pr.headSha);
		const repoDefined = { name: "repo.0123456789abcdef", image: "", template: "", setup: undefined, env: { ROUND_SECRET: "canary-round-2" }, network: "on" as const };
		await createSandboxBackend(settings("local"), dataDir).create({ id: "steward-given", bundle, branch: pr.headRef, sha: pr.headSha, environment: repoDefined });

		// After a restart: the Instance config has only `default`.
		const sandbox = await createSandboxBackend(settings("local"), dataDir).open("steward-given", repoDefined);

		expect(sandbox?.environment.name).toBe("repo.0123456789abcdef");
		expect((await sandbox!.run(["sh", "-c", 'printf "%s" "$ROUND_SECRET"'])).stdout).toBe("canary-round-2");
		await createSandboxBackend(settings("local"), dataDir).destroy("steward-given");
		expect(await createSandboxBackend(settings("local"), dataDir).open("steward-given", repoDefined)).toBeUndefined();
	});
});

describe("docker Sandbox backend destroy by id (fake docker CLI)", () => {
	let folder: string;
	let path: string | undefined;
	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-docker-"));
		await mkdir(join(folder, "bin"));
		await mkdir(join(folder, "containers"));
		// A container is a file in the containers folder. `rm -f` answers as the Docker CLI does.
		const script = [
			"#!/usr/bin/env bash",
			`echo "$*" >> ${JSON.stringify(join(folder, "docker.log"))}`,
			`containers=${JSON.stringify(join(folder, "containers"))}`,
			'if [ "$1 $2" != "rm -f" ]; then echo "fake docker: no fake for $1" >&2; exit 2; fi',
			'if [ "$3" = open-ship-steward-down ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi',
			'if [ -e "$containers/$3" ]; then rm "$containers/$3"; echo "$3"; exit 0; fi',
			'echo "Error response from daemon: No such container: $3" >&2; exit 1',
		].join("\n");
		await writeFile(join(folder, "bin", "docker"), `${script}\n`);
		await chmod(join(folder, "bin", "docker"), 0o755);
		path = process.env.PATH;
		process.env.PATH = `${join(folder, "bin")}:${path ?? ""}`;
	});
	afterEach(async () => {
		process.env.PATH = path;
		await rm(folder, { recursive: true, force: true });
	});

	it("removes the container of the Sandbox, and does nothing when the container does not exist", async () => {
		await writeFile(join(folder, "containers", "open-ship-steward-docker"), "");
		const backend = createSandboxBackend(settings("docker"), join(folder, "data"));

		await backend.destroy("steward-docker");
		expect(await exists(join(folder, "containers", "open-ship-steward-docker"))).toBe(false);

		await backend.destroy("steward-docker");
		expect(await readFile(join(folder, "docker.log"), "utf8")).toBe("rm -f open-ship-steward-docker\nrm -f open-ship-steward-docker\n");
	});

	it("fails with the error of docker when the Docker daemon cannot be reached", async () => {
		const backend = createSandboxBackend(settings("docker"), join(folder, "data"));

		await expect(backend.destroy("steward-down")).rejects.toThrow("docker rm failed: Cannot connect to the Docker daemon");
	});
});

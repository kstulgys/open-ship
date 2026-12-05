import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const RELEASE = join(import.meta.dirname, "..", "scripts", "release.sh");

// Each test runs a copy of scripts/release.sh in a temporary repository folder. The folder has a fake
// scripts/ci.sh, and the PATH has a fake docker. Both write each call to one log, so the test sees the
// order of the steps and that no push happened. No test builds or pushes a real image.
describe("scripts/release.sh", () => {
	let folder: string;
	let log: string;

	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-release-"));
		log = join(folder, "calls.log");
		await mkdir(join(folder, "repo", "scripts"), { recursive: true });
		await mkdir(join(folder, "bin"));
		await copyFile(RELEASE, join(folder, "repo", "scripts", "release.sh"));
		await writeFile(join(folder, "bin", "docker"), `#!/usr/bin/env bash\necho "docker $*" >> ${JSON.stringify(log)}\n`);
		await chmod(join(folder, "bin", "docker"), 0o755);
		await fakeCi(0);
	});
	afterEach(async () => {
		await rm(folder, { recursive: true, force: true });
	});

	async function fakeCi(exitCode: number) {
		await writeFile(join(folder, "repo", "scripts", "ci.sh"), `#!/usr/bin/env bash\necho "ci" >> ${JSON.stringify(log)}\nexit ${exitCode}\n`);
	}

	function release(...args: string[]) {
		return spawnSync("bash", [join(folder, "repo", "scripts", "release.sh"), ...args], {
			encoding: "utf8",
			env: { PATH: `${join(folder, "bin")}:${process.env.PATH ?? ""}` },
		});
	}

	async function calls(): Promise<string[]> {
		const text = await readFile(log, "utf8").catch(() => "");
		return text.split("\n").filter(Boolean);
	}

	it("exits with a usage line and pushes nothing when the owner or the version is missing", async () => {
		for (const args of [[], ["acme"], ["--no-push", "acme"]]) {
			const result = release(...args);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("Usage: scripts/release.sh [--no-push] <owner> <version>");
		}
		expect(await calls()).toEqual([]);
	});

	it("stops before any build or push when scripts/ci.sh fails", async () => {
		await fakeCi(1);
		const result = release("acme", "1.2.0");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("scripts/ci.sh failed. Nothing was pushed.");
		expect(await calls()).toEqual(["ci"]);
	});

	it("runs scripts/ci.sh, then builds for linux/amd64 and linux/arm64 and pushes the version and latest", async () => {
		const result = release("Acme", "1.2.0");
		expect(result.status).toBe(0);
		expect(await calls()).toEqual([
			"ci",
			"docker buildx build --platform linux/amd64,linux/arm64 --tag ghcr.io/acme/open-ship:1.2.0 --tag ghcr.io/acme/open-ship:latest --push .",
		]);
		expect(result.stdout).toContain("Pushed ghcr.io/acme/open-ship:1.2.0 and ghcr.io/acme/open-ship:latest");
		expect(result.stdout).toContain(
			"Next: name 1.2.0 in docs/hosting/*.md, tag v1.2.0 on that commit, and set the image of the Railway template to ghcr.io/acme/open-ship:1.2.0.",
		);
	});

	it("with --no-push, runs scripts/ci.sh and builds for both platforms, and pushes nothing", async () => {
		const result = release("--no-push", "acme", "1.2.0");
		expect(result.status).toBe(0);
		expect(await calls()).toEqual([
			"ci",
			"docker buildx build --platform linux/amd64,linux/arm64 --tag ghcr.io/acme/open-ship:1.2.0 --tag ghcr.io/acme/open-ship:latest .",
		]);
		expect(result.stdout).toContain("--no-push: built ghcr.io/acme/open-ship:1.2.0 for linux/amd64 and linux/arm64. Nothing was pushed.");
		expect(result.stdout).not.toContain("Railway template");
	});
});

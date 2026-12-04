import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const RELEASE = join(import.meta.dirname, "..", "scripts", "release.sh");

// Each test runs a copy of scripts/release.sh in a temporary repository folder. The folder has a fake scripts/ci.sh, a
// package.json and the release notes, and the PATH has a fake git and a fake gh. Each fake writes its call to one log,
// so the test sees the order of the steps and that no tag and no release happened. No test tags or publishes anything.
describe("scripts/release.sh", () => {
	let folder: string;
	let repo: string;
	let log: string;

	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-release-"));
		repo = join(folder, "repo");
		log = join(folder, "calls.log");
		await mkdir(join(repo, "scripts"), { recursive: true });
		await mkdir(join(repo, "docs", "releases"), { recursive: true });
		await mkdir(join(folder, "bin"));
		await copyFile(RELEASE, join(repo, "scripts", "release.sh"));
		await writeFile(join(repo, "package.json"), JSON.stringify({ name: "open-ship", version: "1.2.0" }));
		await writeFile(join(repo, "docs", "releases", "1.2.0.md"), "# Open Ship 1.2.0\n");
		for (const tool of ["git", "gh"]) {
			// `git status --porcelain` prints what FAKE_DIRTY holds, so a test can make the work tree dirty.
			await writeFile(join(folder, "bin", tool), `#!/usr/bin/env bash\necho "${tool} $*" >> ${JSON.stringify(log)}\nif [ "$1 $2" = "status --porcelain" ]; then printf '%s' "${"${FAKE_DIRTY:-}"}"; fi\n`);
			await chmod(join(folder, "bin", tool), 0o755);
		}
		await fakeCi(0);
	});
	afterEach(async () => {
		await rm(folder, { recursive: true, force: true });
	});

	async function fakeCi(exitCode: number) {
		await writeFile(join(repo, "scripts", "ci.sh"), `#!/usr/bin/env bash\necho "ci" >> ${JSON.stringify(log)}\nexit ${exitCode}\n`);
	}

	function release(args: string[], env: Record<string, string> = {}) {
		return spawnSync("bash", [join(repo, "scripts", "release.sh"), ...args], {
			encoding: "utf8",
			env: { PATH: `${join(folder, "bin")}:${process.env.PATH ?? ""}`, ...env },
		});
	}

	async function calls(): Promise<string[]> {
		const text = await readFile(log, "utf8").catch(() => "");
		return text.split("\n").filter((line) => line !== "" && !line.startsWith("git status"));
	}

	it("exits with a usage line and does nothing when the version is missing", async () => {
		for (const args of [[], ["--no-push"], ["1.2.0", "extra"]]) {
			const result = release(args);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("Usage: scripts/release.sh [--no-push] <version>");
		}
		expect(await calls()).toEqual([]);
	});

	it("stops before CI when package.json has another version", async () => {
		const result = release(["1.3.0"]);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("package.json has version 1.2.0, not 1.3.0.");
		expect(await calls()).toEqual([]);
	});

	it("stops before CI when the release notes of the version are missing", async () => {
		await rm(join(repo, "docs", "releases", "1.2.0.md"));
		const result = release(["1.2.0"]);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("docs/releases/1.2.0.md does not exist.");
		expect(await calls()).toEqual([]);
	});

	it("stops before CI when the work tree has changes", async () => {
		const result = release(["1.2.0"], { FAKE_DIRTY: " M README.md\n" });
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("The work tree has changes. Commit them first.");
		expect(await calls()).toEqual([]);
	});

	it("stops before the tag when scripts/ci.sh fails", async () => {
		await fakeCi(1);
		const result = release(["1.2.0"]);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("scripts/ci.sh failed. Nothing was tagged.");
		expect(await calls()).toEqual(["ci"]);
	});

	it("runs scripts/ci.sh, then tags v<version>, pushes the tag and makes the GitHub release from the release notes", async () => {
		const result = release(["1.2.0"]);
		expect(result.status).toBe(0);
		expect(await calls()).toEqual([
			"ci",
			"git tag -a v1.2.0 -m Open Ship 1.2.0",
			"git push origin v1.2.0",
			"gh release create v1.2.0 --title Open Ship 1.2.0 --notes-file docs/releases/1.2.0.md",
		]);
		expect(result.stdout).toContain("Released v1.2.0.");
	});

	it("with --no-push, runs scripts/ci.sh and tags nothing", async () => {
		const result = release(["--no-push", "1.2.0"]);
		expect(result.status).toBe(0);
		expect(await calls()).toEqual(["ci"]);
		expect(result.stdout).toContain("--no-push: CI passed for 1.2.0. Nothing was tagged.");
	});
});

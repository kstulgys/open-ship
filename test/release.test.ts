import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const RELEASE = join(import.meta.dirname, "..", "scripts", "release.sh");

/** The scopes of a classic token that can push to ghcr.io, as GitHub names them in the X-OAuth-Scopes header. */
const SCOPES_WITH_PACKAGES = "gist, read:org, repo, workflow, write:packages";

// Each test runs a copy of scripts/release.sh in a temporary repository folder. The folder has a fake scripts/ci.sh, a
// package.json and the release notes, and the PATH has a fake docker, git and gh. Each fake writes its call to one log, so
// the test sees the order of the steps, and that no image, tag or release went out. No test builds, pushes, tags or
// publishes anything.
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
		const fakes: Record<string, string> = {
			// `git status --porcelain` prints what FAKE_DIRTY holds, so a test can make the work tree dirty.
			git: `if [ "$1 $2" = "status --porcelain" ]; then printf '%s' "${"${FAKE_DIRTY:-}"}"; fi`,
			// `gh api -i user` prints the headers of the token, with the scopes in FAKE_SCOPES.
			gh: [
				`if [ "$1 $2 $3" = "api -i user" ]; then printf 'HTTP/2.0 200 OK\\r\\nX-Oauth-Scopes: %s\\r\\n\\r\\n{}\\n' "${"${FAKE_SCOPES:-}"}"; fi`,
				`if [ "$1 $2 $3 $4" = "api user --jq .login" ]; then echo octocat; fi`,
				`if [ "$1 $2" = "auth token" ]; then echo fake-token; fi`,
			].join("\n"),
			// A failing push exits 1, as a push with no write:packages does.
			docker: `if [ "$1" = login ]; then cat > /dev/null; fi; case " $* " in *" --push "*) [ "${"${FAKE_PUSH_FAILS:-}"}" = 1 ] && exit 1;; esac; exit 0`,
		};
		for (const [tool, body] of Object.entries(fakes)) {
			await writeFile(join(folder, "bin", tool), `#!/usr/bin/env bash\necho "${tool} $*" >> ${JSON.stringify(log)}\n${body}\n`);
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
			env: { PATH: `${join(folder, "bin")}:${process.env.PATH ?? ""}`, FAKE_SCOPES: SCOPES_WITH_PACKAGES, ...env },
		});
	}

	/** The calls that change something or run CI: not the reads of the work tree and of the token. */
	async function calls(): Promise<string[]> {
		const text = await readFile(log, "utf8").catch(() => "");
		return text.split("\n").filter((line) => line !== "" && !/^git status|^gh api|^gh auth token/.test(line));
	}

	it("exits with a usage line and does nothing when the version is missing", async () => {
		for (const args of [[], ["--dry-run"], ["1.2.0", "extra"]]) {
			const result = release(args);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("Usage: scripts/release.sh [--dry-run] <version>");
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

	it("stops before CI and tells the Owner to refresh the gh token when it cannot write packages", async () => {
		const result = release(["1.2.0"], { FAKE_SCOPES: "gist, read:org, repo, workflow" });
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("The gh token has no write:packages scope, so the push to ghcr.io would fail. Run: gh auth refresh -s write:packages");
		expect(await calls()).toEqual([]);
	});

	it("stops before the image when scripts/ci.sh fails", async () => {
		await fakeCi(1);
		const result = release(["1.2.0"]);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("scripts/ci.sh failed. Nothing was pushed or tagged.");
		expect(await calls()).toEqual(["ci"]);
	});

	it("runs CI, pushes the image for both platforms, then tags, pushes the tag and makes the GitHub release", async () => {
		const result = release(["1.2.0"]);
		expect(result.status).toBe(0);
		expect(await calls()).toEqual([
			"ci",
			"docker login ghcr.io -u octocat --password-stdin",
			"docker buildx build --platform linux/amd64,linux/arm64 --tag ghcr.io/kstulgys/open-ship:1.2.0 --tag ghcr.io/kstulgys/open-ship:latest --push .",
			"git tag -a v1.2.0 -m Open Ship 1.2.0",
			"git push origin v1.2.0",
			"gh release create v1.2.0 --title Open Ship 1.2.0 --notes-file docs/releases/1.2.0.md",
			"docker logout ghcr.io",
		]);
		expect(result.stdout).toContain("Released v1.2.0: ghcr.io/kstulgys/open-ship:1.2.0, ghcr.io/kstulgys/open-ship:latest and the GitHub release.");
	});

	it("tags nothing when the image push fails", async () => {
		const result = release(["1.2.0"], { FAKE_PUSH_FAILS: "1" });
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("The push of ghcr.io/kstulgys/open-ship:1.2.0 failed. Nothing was tagged.");
		expect((await calls()).filter((call) => /^git |^gh /.test(call))).toEqual([]);
		expect(await calls()).toContain("docker logout ghcr.io");
	});

	it("with --dry-run, runs CI and builds the image for both platforms, and pushes and tags nothing", async () => {
		const result = release(["--dry-run", "1.2.0"]);
		expect(result.status).toBe(0);
		expect(await calls()).toEqual([
			"ci",
			"docker buildx build --platform linux/amd64,linux/arm64 --tag ghcr.io/kstulgys/open-ship:1.2.0 --tag ghcr.io/kstulgys/open-ship:latest .",
		]);
		expect(result.stdout).toContain("--dry-run: CI passed, and ghcr.io/kstulgys/open-ship:1.2.0 builds for linux/amd64 and linux/arm64. Nothing was pushed or tagged.");
	});

	it("with --dry-run, warns about a gh token that cannot write packages, and goes on", async () => {
		const result = release(["--dry-run", "1.2.0"], { FAKE_SCOPES: "repo" });
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("--dry-run: The gh token has no write:packages scope, so the push to ghcr.io would fail. Run: gh auth refresh -s write:packages");
		expect(await calls()).toContain("ci");
	});
});

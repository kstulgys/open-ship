import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

// The Instance runs on Bun (ADR 0010). packageManager, engines.bun and the Bun types must name the same Bun version, so
// that the code is checked against the Bun that runs it. A version bump changes all of them.
describe("Bun version", () => {
	async function readPackageJson() {
		return JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
	}

	it("names one Bun version in packageManager, engines.bun and @types/bun", async () => {
		const pkg = await readPackageJson();
		const version = /^bun@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager)?.[1];
		expect(version, "the Bun version of packageManager").toMatch(/^\d+\.\d+\.\d+$/);
		expect(pkg.engines).toEqual({ bun: `>=${version}` });
		expect(pkg.devDependencies["@types/bun"]).toBe(version);
	});

	it("has no Node types", async () => {
		const pkg = await readPackageJson();
		expect(pkg.devDependencies).not.toHaveProperty("@types/node");
	});
});

// `bun test` starts Bun's own test runner, which does not run this suite. The preload in bunfig.toml stops it.
describe("bun test", () => {
	it("stops before it runs a test file and names bun run test", async () => {
		const result = await promisify(execFile)(process.execPath, ["test"], { cwd: ROOT, timeout: 20_000 }).then(
			({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
			(error: { code?: number; stdout?: string; stderr?: string }) => ({
				code: error.code,
				output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
			}),
		);
		expect(result.code).not.toBe(0);
		expect(result.output).toContain("bun run test");
		// Bun prints the name of the first test file before the preload runs, so only a test result shows a run.
		expect(result.output).not.toMatch(/\((pass|fail|skip|todo)\)/);
		expect(result.output).not.toMatch(/Ran \d+ tests?/);
	});
});

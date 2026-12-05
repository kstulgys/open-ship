import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

// The Instance runs on Bun (ADR 0010). The image tag, packageManager, engines.bun and the Bun types must name the same
// Bun version, so that the image runs the Bun that the code is checked against. A version bump changes all of them.
describe("Bun version", () => {
	async function readImageVersionAndPackageJson() {
		const dockerfile = await readFile(join(ROOT, "Dockerfile"), "utf8");
		const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
		const image = /^FROM oven\/bun:(\d+\.\d+\.\d+)-slim$/m.exec(dockerfile)?.[1];
		return { image, pkg };
	}

	it("names the image's Bun version in packageManager, engines.bun and @types/bun", async () => {
		const { image, pkg } = await readImageVersionAndPackageJson();
		expect(image, "the FROM line of the Dockerfile").toMatch(/^\d+\.\d+\.\d+$/);
		expect(pkg.packageManager).toBe(`bun@${image}`);
		expect(pkg.engines).toEqual({ bun: `>=${image}` });
		expect(pkg.devDependencies["@types/bun"]).toBe(image);
	});

	it("has no Node types", async () => {
		const { pkg } = await readImageVersionAndPackageJson();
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

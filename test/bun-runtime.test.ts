import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

// The Instance runs on Bun (ADR 0010). The image tag, packageManager, engines.bun and the Bun types must name the same
// Bun version, so that the image runs the Bun that the code is checked against. A version bump changes all of them.
describe("Bun runtime", () => {
	async function versions() {
		const dockerfile = await readFile(join(ROOT, "Dockerfile"), "utf8");
		const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
		const image = /^FROM oven\/bun:(\d+\.\d+\.\d+)-slim$/m.exec(dockerfile)?.[1];
		return { image, pkg };
	}

	it("starts the image from a Bun slim image with a pinned patch version", async () => {
		const { image } = await versions();
		expect(image, "the FROM line of the Dockerfile").toMatch(/^\d+\.\d+\.\d+$/);
	});

	it("names the image's Bun version in packageManager, engines.bun and @types/bun", async () => {
		const { image, pkg } = await versions();
		expect(pkg.packageManager).toBe(`bun@${image}`);
		expect(pkg.engines).toEqual({ bun: `>=${image}` });
		expect(pkg.devDependencies["@types/bun"]).toBe(image);
	});

	it("has no Node types", async () => {
		const { pkg } = await versions();
		expect(pkg.devDependencies).not.toHaveProperty("@types/node");
		expect(pkg.dependencies).not.toHaveProperty("@types/node");
	});
});

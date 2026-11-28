import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

// The Sprites SDK (@fly/sprites) needs Node 24 or later. The image, the engines field and the Node types
// must name the same major version, so that the Instance runs on the Node that its code is checked against.
describe("Node runtime", () => {
	it("starts the image from Node 24 slim", async () => {
		const dockerfile = await readFile(join(ROOT, "Dockerfile"), "utf8");
		expect(dockerfile).toMatch(/^FROM node:24-bookworm-slim$/m);
	});

	it("names Node 24 in engines and @types/node", async () => {
		const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
		expect(pkg.engines.node).toBe(">=24.0.0");
		expect(pkg.devDependencies["@types/node"]).toMatch(/^24\./);
	});
});

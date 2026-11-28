import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("railway.json", () => {
	it("builds the Dockerfile, checks /healthz, and keeps one replica with the data volume at /data", async () => {
		const config = JSON.parse(await readFile(join(import.meta.dirname, "..", "railway.json"), "utf8"));
		expect(config.build).toEqual({ builder: "DOCKERFILE", dockerfilePath: "Dockerfile" });
		expect(config.deploy).toMatchObject({ healthcheckPath: "/healthz", numReplicas: 1, requiredMountPath: "/data" });
	});
});

// The dashboard assets reach a bundle of the Instance program through src/dashboard/asset-files.ts, which
// scripts/dashboard-assets.ts writes from the files in src/dashboard/assets/.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assetModule, MODULE } from "../scripts/dashboard-assets.ts";

describe("the dashboard assets of a bundle", () => {
	it("hold each file of src/dashboard/assets: run bun scripts/dashboard-assets.ts after a change", () => {
		expect(readFileSync(MODULE, "utf8")).toBe(assetModule());
	});
});

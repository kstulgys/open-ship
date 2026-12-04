// scripts/rivet-env.ts turns the state record of the pool of an Instance stack into the four RIVET_* variables that
// `open-ship import-0.3` and `open-ship personal-sign-ins` need. The Operator pipes the record into it:
//   bun alchemy state read OpenShip/<stage>/Nodes --reveal | bun scripts/rivet-env.ts > rivet.env
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "rivet-env.ts");

function rivetEnv(stdin: string) {
	return spawnSync("bun", [SCRIPT], { input: stdin, encoding: "utf8" });
}

/** The record that `bun alchemy state read OpenShip/prod/Nodes --reveal` printed for a Docker stack on 2026-12-04. */
const POOL_RECORD = {
	status: "created",
	fqn: "Nodes",
	logicalId: "Nodes",
	resourceType: "Rivet.Pool",
	props: {
		endpoint: "http://localhost:6420",
		token: { __redacted__: "0123456789abcdef" },
		namespace: "openship-rivetnamespace-prod-jnbxksp75xuqtc66",
		name: "openship-prod-nodes",
	},
};

describe("scripts/rivet-env.ts", () => {
	it("prints the endpoint, token, namespace and pool of the pool record as RIVET_* lines", () => {
		const result = rivetEnv(JSON.stringify(POOL_RECORD, null, 2));
		expect(result.status).toBe(0);
		expect(result.stdout).toBe(
			[
				"RIVET_ENDPOINT=http://localhost:6420",
				"RIVET_TOKEN=0123456789abcdef",
				"RIVET_NAMESPACE=openship-rivetnamespace-prod-jnbxksp75xuqtc66",
				"RIVET_POOL=openship-prod-nodes",
				"",
			].join("\n"),
		);
	});

	it("refuses a record whose token is masked, because the state was read with no --reveal", () => {
		const masked = { ...POOL_RECORD, props: { ...POOL_RECORD.props, token: { __redacted__: "<redacted>" } } };
		const result = rivetEnv(JSON.stringify(masked));
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("--reveal");
	});

	it("refuses a record that is not the pool of an Instance stack", () => {
		const result = rivetEnv(JSON.stringify({ ...POOL_RECORD, resourceType: "Rivet.Namespace" }));
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("OpenShip/<stage>/Nodes");
	});
});

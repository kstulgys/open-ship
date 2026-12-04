// The Sandbox lifecycle, through the SandboxBackend interface, on every Sandbox driver that has a fake. Each driver
// has a file in test/sandbox-drivers/. The cases see what a caller of the Sandbox backend sees: a Sandbox that opens or
// does not, the result of a command, the commits that come out, and the Sandboxes left on the backend.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SandboxEnvironment } from "../src/instance-config/instance-config.ts";
import { daemonFile } from "../src/sandbox/lifecycle.ts";
import type { SandboxSpec } from "../src/sandbox/sandbox.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { type DriverCase, type DriverFixture, environment } from "./sandbox-drivers/driver-case.ts";

const FOLDER = join(import.meta.dirname, "sandbox-drivers");
const cases: DriverCase[] = await Promise.all(
	readdirSync(FOLDER)
		.filter((file) => file.endsWith(".ts") && file !== "driver-case.ts")
		.sort()
		.map(async (file) => ((await import(join(FOLDER, file))) as { driverCase: DriverCase }).driverCase),
);
const REPO = { owner: "acme", name: "app" };

describe.each(cases)("Sandbox lifecycle on the $name driver", (driverCase) => {
	let fixture: DriverFixture;
	let forge: FakeForge;
	let number = 0;
	beforeEach(async () => {
		fixture = await driverCase.setup();
		forge = new FakeForge();
	});
	afterEach(async () => {
		await forge.dispose();
		await fixture.dispose();
	});

	/** A spec for a new Sandbox of a pull request that changes `a.txt` to `b`. */
	async function spec(id: string, env: SandboxEnvironment = environment()): Promise<SandboxSpec> {
		number += 1;
		const pr = await forge.addGitPullRequest({ repo: "acme/app", number }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
		return { id, bundle: await forge.exportBranch(REPO, pr.headRef, pr.headSha), branch: pr.headRef, sha: pr.headSha, environment: env };
	}

	it("creates a Sandbox with the checkout, and opens it from a new backend after a restart", async () => {
		const s = await spec("steward-1");
		const created = await fixture.backend().create(s);
		expect(await created.head()).toBe(s.sha);
		expect((await created.run(["cat", "a.txt"])).stdout).toBe("b\n");

		const opened = await fixture.backend().open("steward-1", s.environment);

		expect(await opened?.head()).toBe(s.sha);
		expect(await fixture.live()).toEqual(["steward-1"]);
	});

	it("gives the ready Sandbox that the id names when create runs again", async () => {
		const s = await spec("steward-again");
		await (await fixture.backend().create(s)).run(["touch", "kept.txt"]);

		const again = await fixture.backend().create(s);

		expect((await again.run(["cat", "kept.txt"])).exitCode).toBe(0);
		expect(await fixture.live()).toEqual(["steward-again"]);
	});

	it("does not open a half-made Sandbox, and create replaces it", async () => {
		await fixture.addHalfMade("steward-half");
		const s = await spec("steward-half");

		expect(await fixture.backend().open("steward-half", s.environment)).toBeUndefined();
		const created = await fixture.backend().create(s);

		expect(await created.head()).toBe(s.sha);
		expect(await fixture.live()).toEqual(["steward-half"]);
	});

	it("destroys a Sandbox by id with no Sandbox environment, and a second destroy does nothing", async () => {
		const s = await spec("steward-gone");
		await fixture.backend().create(s);

		await fixture.backend().destroy("steward-gone");

		expect(await fixture.live()).toEqual([]);
		expect(await fixture.backend().open("steward-gone", s.environment)).toBeUndefined();
		await fixture.backend().destroy("steward-gone");
	});

	it("gives a command the fixed variables and the variables of the Sandbox environment, and no Instance variable", async () => {
		process.env.OPEN_SHIP_INSTANCE_CANARY = "instance-secret";
		try {
			const s = await spec("steward-vars", environment({ env: { ROUND_VALUE: "round-value", HOME: "/not-the-home" } }));
			const sandbox = await fixture.backend().create(s);

			const r = await sandbox.run(["sh", "-c", 'printf "%s|%s|%s" "$ROUND_VALUE" "$HOME" "${OPEN_SHIP_INSTANCE_CANARY-unset}"']);

			expect(sandbox.target.env.HOME).not.toBe("/not-the-home");
			expect(sandbox.target.env.ROUND_VALUE).toBe("round-value");
			expect(r.stdout).toBe(`round-value|${sandbox.target.env.HOME}|unset`);
		} finally {
			delete process.env.OPEN_SHIP_INSTANCE_CANARY;
		}
	});

	it("takes the code in as a bundle and gives the new commits out as a bundle", async () => {
		const s = await spec("steward-commits");
		const sandbox = await fixture.backend().create(s);
		await sandbox.run(["sh", "-c", "echo c > a.txt"]);

		expect(await sandbox.commitAll("Change a")).toBe(true);
		const bundle = await sandbox.exportCommits(s.sha);
		await forge.pushCommits(REPO, { branch: s.branch, bundle: bundle!, oldSha: s.sha, newSha: await sandbox.head() });

		expect(await forge.fileAt("acme/app", s.branch, "a.txt")).toBe("c");
		expect(await sandbox.exportCommits(await sandbox.head())).toBeUndefined();
	});

	it("checks the backend with git --version and leaves no Sandbox", async () => {
		expect(await fixture.backend().check(environment())).toMatch(/^git version /);
		expect(await fixture.live()).toEqual([]);
	});

	it("creates, opens and checks a Sandbox of a network: off environment", async () => {
		const off = environment({ name: "offline", network: "off" });
		const s = await spec("steward-off", off);
		await fixture.backend().create(s);

		expect(await (await fixture.backend().open("steward-off", off))?.head()).toBe(s.sha);
		expect(await fixture.backend().check(off)).toMatch(/^git version /);
	});

	describe.runIf(driverCase.enforcesNetwork)("network read-back", () => {
		const off = environment({ name: "offline", network: "off" });

		it("does not open a half-made Sandbox of a network: off environment that reports the network on, and create replaces it", async () => {
			await fixture.addHalfMade("steward-half-off");
			const s = await spec("steward-half-off", off);

			expect(await fixture.backend().open("steward-half-off", off)).toBeUndefined();
			const created = await fixture.backend().create(s);

			expect(await created.head()).toBe(s.sha);
			expect(await fixture.live()).toEqual(["steward-half-off"]);
		});

		it("destroys a Sandbox of a network: off environment that reports the network on at create", async () => {
			fixture.reportNetworkOn();

			await expect(fixture.backend().create(await spec("steward-net", off))).rejects.toThrow(/network: off/);
			expect(await fixture.live()).toEqual([]);
		});

		it("destroys a Sandbox that reports the network on when it opens after a restart", async () => {
			await fixture.backend().create(await spec("steward-net", off));
			fixture.reportNetworkOn();

			await expect(fixture.backend().open("steward-net", off)).rejects.toThrow(/network: off/);
			expect(await fixture.live()).toEqual([]);
		});

		it("fails each open of a Sandbox that reports the network on with the network error, when the opens run at the same time", async () => {
			await fixture.backend().create(await spec("steward-net", off));
			fixture.reportNetworkOn();
			const backend = fixture.backend();

			const opens = await Promise.allSettled([backend.open("steward-net", off), backend.open("steward-net", off)]);

			for (const open of opens) {
				expect(open.status).toBe("rejected");
				expect(String((open as PromiseRejectedResult).reason)).toMatch(/network: off/);
			}
			expect(await fixture.live()).toEqual([]);
		});

		it("fails the check when the Sandbox reports the network on, and leaves no Sandbox", async () => {
			fixture.reportNetworkOn();

			await expect(fixture.backend().check(off)).rejects.toThrow(/network: off/);
			expect(await fixture.live()).toEqual([]);
		});
	});
});

// The nodes of an Instance stack run the Instance program as a bundle, with no pi-env folder next to it. Their image
// installs pi-env and names its folder in OPEN_SHIP_PI_ENV_PACKAGE (src/stack/node-image/Dockerfile).
describe("The pi-env daemon that a Sandbox gets", () => {
	it("comes from OPEN_SHIP_PI_ENV_PACKAGE when it is set, and from the pi-env package otherwise", () => {
		const env = { OPEN_SHIP_PI_ENV_PACKAGE: "/app/node_modules/@earendil-works/pi-env" };
		expect(daemonFile("x64", env)).toBe("/app/node_modules/@earendil-works/pi-env/bin/pi-env-linux-x64/pi-env");
		expect(daemonFile("arm64", env)).toBe("/app/node_modules/@earendil-works/pi-env/bin/pi-env-linux-arm64/pi-env");
		expect(daemonFile("x64", {})).toMatch(/@earendil-works\/pi-env\/bin\/pi-env-linux-x64\/pi-env$/);
	});
});

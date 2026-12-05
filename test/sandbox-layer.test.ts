// The Sandbox Layer of the Instance program, on every Sandbox driver that has a fake (test/sandbox-drivers/). A Steward
// round reaches its Sandbox through `AI.Sandboxes`: the Layer opens the Sandbox that the round created, by its key, with
// the Sandbox lifecycle around the driver. The cases see what a round sees: the commands and the files of the checkout,
// the commits that come out, and the Sandboxes left on the platform. A new Layer on a new backend is an Instance after a
// restart. The Sandbox lifecycle suite (test/sandbox-lifecycle.test.ts) has the cases of the backend itself.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sandboxes } from "@alchemy.run/ai/Sandbox";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executionEnv } from "../src/program/coding-tools.ts";
import type { SandboxEnvironment } from "../src/instance-config/instance-config.ts";
import { EXEC_TARGET, type OpenShipSandboxHandle, RoundSpecs, roundSandboxesLive, roundSpecsLive } from "../src/program/sandboxes.ts";
import { DEFAULT_SANDBOX_IMAGE } from "../src/sandbox/docker.ts";
import { createSandboxBackend, type SandboxBackend, type SandboxSpec } from "../src/sandbox/sandbox.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { type DriverCase, type DriverFixture, environment, sandboxSettings } from "./sandbox-drivers/driver-case.ts";

const FOLDER = join(import.meta.dirname, "sandbox-drivers");
const cases: DriverCase[] = await Promise.all(
	readdirSync(FOLDER)
		.filter((file) => file.endsWith(".ts") && file !== "driver-case.ts")
		.sort()
		.map(async (file) => ((await import(join(FOLDER, file))) as { driverCase: DriverCase }).driverCase),
);
const REPO = { owner: "acme", name: "app" };

interface CommandResult {
	readonly stdout: string;
	readonly exitCode: number;
}

/** The Sandbox Layer of one Instance process whose rounds use `backend`. */
async function sandboxLayer(backend: SandboxBackend) {
	const context = await Effect.runPromise(Effect.scoped(Layer.build(Layer.provideMerge(roundSandboxesLive, roundSpecsLive))));
	// The Layer needs no more of the runtime context than these two services.
	const run = <A>(effect: Effect.Effect<A, unknown, any>) =>
		Effect.runPromise(Effect.provide(effect, context) as Effect.Effect<A, unknown>);
	return {
		/** Open the Sandbox of `key` as a round of `environment` does. */
		open: (key: string, environment: SandboxEnvironment) =>
			run(
				Effect.gen(function* () {
					(yield* RoundSpecs).put(key, { backend, environment });
					return (yield* (yield* Sandboxes).open(key)) as OpenShipSandboxHandle;
				}),
			),
		remove: (key: string) =>
			run(
				Effect.gen(function* () {
					yield* (yield* Sandboxes).remove(key);
				}),
			),
		exec: (handle: OpenShipSandboxHandle, command: string) => run(handle.exec(command) as Effect.Effect<CommandResult, unknown>),
	};
}

/** Whether a Docker daemon answers here: the docker driver then also runs on it, not only on the fake docker CLI. */
const DOCKER_DAEMON = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

/** The coding tools of a round read and write the files of the checkout in the Sandbox of `s`, which `backend` creates. */
async function filesThroughCodingTools(backend: SandboxBackend, s: SandboxSpec): Promise<void> {
	await backend.create(s);
	const layer = await sandboxLayer(backend);
	const handle = await layer.open(s.id, s.environment);
	const tools = executionEnv(handle[EXEC_TARGET]);
	try {
		expect(await tools.env.readTextFile("a.txt", BACKGROUND_CONTEXT)).toEqual({ ok: true, value: "b\n" });
		expect(await tools.env.writeFile("notes.txt", "written\n", BACKGROUND_CONTEXT)).toMatchObject({ ok: true });

		expect((await layer.exec(handle, "cat notes.txt")).stdout).toBe("written\n");
	} finally {
		tools.close();
	}
}

describe.each(cases)("The Sandbox Layer on the $name driver", (driverCase) => {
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

	it("opens the Sandbox that a round created and runs a command in its checkout, and opens it again after a restart", async () => {
		const s = await spec("steward-layer");
		await fixture.backend().create(s);
		const layer = await sandboxLayer(fixture.backend());

		const handle = await layer.open("steward-layer", s.environment);

		expect(await layer.exec(handle, "cat a.txt")).toMatchObject({ stdout: "b\n", exitCode: 0 });
		const restarted = await sandboxLayer(fixture.backend());
		const again = await restarted.open("steward-layer", s.environment);
		expect((await restarted.exec(again, "git rev-parse HEAD")).stdout.trim()).toBe(s.sha);
		expect(await fixture.live()).toEqual(["steward-layer"]);
	});

	it("opens no Sandbox for a key that no round created", async () => {
		const layer = await sandboxLayer(fixture.backend());

		await expect(layer.open("steward-none", environment())).rejects.toThrow();
		expect(await fixture.live()).toEqual([]);
	});

	it("gives a command the variables of the Sandbox environment and no Instance variable", async () => {
		process.env.OPEN_SHIP_INSTANCE_CANARY = "instance-secret";
		try {
			const s = await spec("steward-layer-vars", environment({ env: { ROUND_VALUE: "round-value" } }));
			await fixture.backend().create(s);
			const layer = await sandboxLayer(fixture.backend());
			const handle = await layer.open("steward-layer-vars", s.environment);

			const r = await layer.exec(handle, 'printf "%s|%s" "$ROUND_VALUE" "${OPEN_SHIP_INSTANCE_CANARY-unset}"');

			expect(r.stdout).toBe("round-value|unset");
		} finally {
			delete process.env.OPEN_SHIP_INSTANCE_CANARY;
		}
	});

	// The fake docker CLI reads all the input of `docker exec -i` before it runs the command. The pi-env connection of the
	// coding tools talks over that input, so on the docker driver this case runs on a real Docker daemon (see below).
	it.skipIf(driverCase.name === "docker")("reads and writes the files of the checkout through the environment of the coding tools", async () => {
		await filesThroughCodingTools(fixture.backend(), await spec("steward-layer-files"));
	});

	it("takes the code in as a bundle and gives a commit of the round out as a bundle", async () => {
		const s = await spec("steward-layer-commits");
		await fixture.backend().create(s);
		const layer = await sandboxLayer(fixture.backend());
		await layer.exec(await layer.open("steward-layer-commits", s.environment), "echo c > a.txt");

		const sandbox = (await fixture.backend().open("steward-layer-commits", s.environment))!;
		expect(await sandbox.commitAll("Change a")).toBe(true);
		const bundle = await sandbox.exportCommits(s.sha);
		await forge.pushCommits(REPO, { branch: s.branch, bundle: bundle!, oldSha: s.sha, newSha: await sandbox.head() });

		expect(await forge.fileAt("acme/app", s.branch, "a.txt")).toBe("c");
	});

	it("removes the Sandbox of a key, and opens it no more", async () => {
		const s = await spec("steward-layer-gone");
		await fixture.backend().create(s);
		const layer = await sandboxLayer(fixture.backend());
		await layer.open("steward-layer-gone", s.environment);

		await layer.remove("steward-layer-gone");

		expect(await fixture.live()).toEqual([]);
		await expect(layer.open("steward-layer-gone", s.environment)).rejects.toThrow();
	});

	it("refuses a create past the Sandbox limit and leaves no Sandbox, then creates it when another Sandbox is gone", async (context) => {
		if (!fixture.limitSandboxes) return context.skip();
		fixture.limitSandboxes(1);
		const first = await spec("steward-limit-1");
		const second = { ...first, id: "steward-limit-2" };
		await fixture.backend().create(first);

		await expect(fixture.backend().create(second)).rejects.toThrow(/limit/i);
		expect(await fixture.live()).toEqual(["steward-limit-1"]);

		const layer = await sandboxLayer(fixture.backend());
		await layer.open("steward-limit-1", first.environment);
		await layer.remove("steward-limit-1");
		await fixture.backend().create(second);
		expect(await fixture.live()).toEqual(["steward-limit-2"]);
	});
});

describe.skipIf(!DOCKER_DAEMON)("The Sandbox Layer on the docker driver with a real Docker daemon", () => {
	let forge: FakeForge;
	let dataDir: string;
	let backend: SandboxBackend;
	beforeEach(async () => {
		forge = new FakeForge();
		dataDir = await mkdtemp(join(tmpdir(), "open-ship-docker-"));
		backend = createSandboxBackend(sandboxSettings("docker"), dataDir);
	});
	afterEach(async () => {
		await backend.destroy("steward-layer-docker-files");
		await forge.dispose();
		await rm(dataDir, { recursive: true, force: true });
	});

	it("reads and writes the files of the checkout through the environment of the coding tools", async () => {
		const pr = await forge.addGitPullRequest({ repo: "acme/app", number: 1 }, { base: { "a.txt": "a\n" }, head: { "a.txt": "b\n" } });
		const bundle = await forge.exportBranch(REPO, pr.headRef, pr.headSha);
		// An image with git: the checkout runs git in the Sandbox, and the debian:12 of the fake drivers has none.
		const from = process.env.OPEN_SHIP_TEST_DOCKER_IMAGE ?? DEFAULT_SANDBOX_IMAGE;
		await filesThroughCodingTools(backend, { id: "steward-layer-docker-files", bundle, branch: pr.headRef, sha: pr.headSha, environment: environment({ from }) });
	}, 300_000);
});

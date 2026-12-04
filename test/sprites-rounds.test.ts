// The sprites Sandbox backend in Steward rounds, on the fake Sprites API of test/harness/fake-sprites.ts. The fake runs
// each command on the test host, so the code bundle, the setup script and the pi-env daemon really run. These tests keep
// what is special to Sprites; the Sandbox lifecycle on the sprites driver is in test/sandbox-lifecycle.test.ts. The
// opt-in test against real Sprites is in test/sprites-contract.test.ts.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SandboxSettings } from "../src/instance-config/instance-config.ts";
import { createSandboxBackend } from "../src/sandbox/sandbox.ts";
import { FakeForge, type FakePullRequest } from "./harness/fake-forge.ts";
import { FakeSprites } from "./harness/fake-sprites.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const TOKEN = "fake-org/1/sprites-token-for-round-tests";
const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const MIB = 1024 * 1024;

async function failingPullRequest(forge: FakeForge, number: number, base: Record<string, string> = {}): Promise<FakePullRequest> {
	const pr = await forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM, ...base }, head: { "src/sum.ts": BROKEN_SUM } },
	);
	forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

describe.each(RUNTIMES)("Steward rounds on the sprites backend (fake Sprites API) (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	let sprites: FakeSprites;
	beforeEach(async () => {
		sprites = await FakeSprites.start(TOKEN);
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await sprites.close();
	});

	function onSprites(sandbox: Record<string, unknown> = {}, env: Record<string, string> = {}): TestInstanceOptions {
		return {
			config: (c) => (c.sandbox = { backend: "sprites", sprites: { api_url: sprites.url }, ...sandbox }),
			env: { SPRITES_TOKEN: TOKEN, ...env },
		};
	}

	const stewardSprites = () => sprites.created.filter((name) => name.startsWith("open-ship-steward-"));

	it(
		"runs a round in its own Sprite with a code bundle over 16 MiB, runs the setup script with the variables, pushes the fix and removes the Sprite",
		async () => {
			instance = await startOn(
				onSprites(
					{
						environments: { ci: { env: ["CI_CANARY"], setup: 'printf "setup saw %s" "$CI_CANARY" > "$HOME/setup.txt"\n' } },
						default_environment: "ci",
					},
					{ CI_CANARY: "canary-sprites-variable-1" },
				),
			);
			// Random text does not compress, so the code bundle is larger than one Sprites file write.
			const pr = await failingPullRequest(instance.forge, 61, { "assets/blob.txt": randomBytes(18 * MIB).toString("base64") });
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: 'git log --oneline -1; cat "$HOME/setup.txt"; echo; env' });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "edit", {
				path: "src/sum.ts",
				edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
			});
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed on Sprites." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, 60_000);
			await instance.forge.waitFor(() => stewardSprites().length > 0 && sprites.live().length === 0, 30_000);

			const text = seen[0]!.text;
			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false });
			expect(text).toContain("setup saw canary-sprites-variable-1");
			expect(text).toContain("CI_CANARY=canary-sprites-variable-1");
			expect(text).not.toContain("SPRITES_TOKEN");
			expect(text).not.toContain(TOKEN);
			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			expect(stewardSprites()).toHaveLength(1);
			// With the network on, the Sprite keeps the network policy that it has.
			expect(sprites.policyUpdates).toEqual([]);
			expect(Math.max(...sprites.execs.map((e) => e.stdinBytes))).toBeGreaterThan(16 * MIB);
			// After an Instance crash, the pi-env daemon stops 30 s after its WebSocket closes, so it does not keep the Sprite awake.
			const daemons = sprites.execs.filter((e) => e.argv[0]?.endsWith("/pi-env"));
			expect(daemons.length).toBeGreaterThan(0);
			for (const daemon of daemons) expect(daemon.maxRunAfterDisconnect).toBe("30s");
			// The token goes only in the Authorization header of the Sprites API; the variables go on stdin.
			for (const exec of sprites.execs) {
				expect(exec.url).not.toContain(TOKEN);
				expect(exec.url).not.toContain("canary-sprites-variable-1");
				expect(Object.values(exec.env ?? {}).join("\n")).not.toContain(TOKEN);
			}
		},
		120_000,
	);

	it(
		"continues a round in the same Sprite after an Instance restart",
		async () => {
			instance = await startOn(onSprites());
			const pr = await failingPullRequest(instance.forge, 62);
			instance.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
			const hung = instance.steward.hang();

			await instance.sendComment(pr, "@open-ship steward");
			await hung.reached;
			await instance.stop();
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed after a restart." });
			await instance.boot();
			await instance.forge.waitFor((f) => f.pushes.length === 1 && instance!.steward.pending === 0, 60_000);

			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			expect(stewardSprites()).toHaveLength(1);
		},
		120_000,
	);
});

describe("sprites Sandbox backend: the Sprite of a Sandbox id and its network policy", () => {
	let sprites: FakeSprites;
	let forge: FakeForge;
	let dataDir: string;
	beforeEach(async () => {
		sprites = await FakeSprites.start(TOKEN);
		forge = new FakeForge();
		dataDir = await mkdtemp(join(tmpdir(), "open-ship-sprites-"));
	});
	afterEach(async () => {
		await sprites.close();
		await forge.dispose();
		await rm(dataDir, { recursive: true, force: true });
	});

	function settings(network: "on" | "off" = "on"): SandboxSettings {
		return {
			backend: "sprites",
			environments: new Map([["default", { name: "default", setup: undefined, env: {}, network }]]),
			defaultEnvironment: "default",
			repoEnvironments: false,
			repoSecrets: {},
			sprites: { tokenEnv: "SPRITES_TOKEN", token: TOKEN, apiUrl: sprites.url },
		};
	}

	it("keeps the Sprite name of the longest Sandbox id within 63 characters, and two such ids get two Sprites", async () => {
		const pr = await failingPullRequest(forge, 67);
		const bundle = await forge.exportBranch({ owner: "acme", name: "app" }, pr.headRef, pr.headSha);
		const longest = `steward-${"a".repeat(53)}-1`;
		const twin = `steward-${"a".repeat(53)}-2`;
		expect(longest).toHaveLength(63);

		for (const id of [longest, twin]) {
			await createSandboxBackend(settings(), dataDir).create({ id, bundle, branch: pr.headRef, sha: pr.headSha, environment: settings().environments.get("default")! });
		}

		expect(sprites.live()).toHaveLength(2);
		for (const name of sprites.live()) {
			expect(name.length).toBeLessThanOrEqual(63);
			expect(name).toMatch(/^open-ship-steward-a+-[0-9a-f]+$/);
		}
		const again = await createSandboxBackend(settings(), dataDir).open(longest, settings().environments.get("default")!);
		expect(await again?.head()).toBe(pr.headSha);
		await again!.dispose();
		expect(sprites.live()).toHaveLength(1);
	});

	it("sets the policy that denies every domain before the Sprite runs a command, for network: off", async () => {
		const pr = await failingPullRequest(forge, 64);
		const bundle = await forge.exportBranch({ owner: "acme", name: "app" }, pr.headRef, pr.headSha);
		const environment = settings("off").environments.get("default")!;

		await createSandboxBackend(settings("off"), dataDir).create({ id: "steward-deny", bundle, branch: pr.headRef, sha: pr.headSha, environment });

		expect(sprites.policyUpdates).toEqual([
			{ sprite: "open-ship-steward-deny", policy: { rules: [{ domain: "*", action: "deny" }] }, execsBefore: 0 },
		]);
	});
});

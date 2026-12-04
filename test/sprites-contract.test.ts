// Contract tests: the sprites Sandbox backend against real Sprites. Opt-in and local only (never GitHub Actions).
// Run: OPEN_SHIP_SPRITES_CONTRACT=1 SPRITES_TOKEN=<token> bun run test test/sprites-contract.test.ts
// Without SPRITES_TOKEN, only the wrong-token check runs. Each test removes the Sprites that it starts.
import { randomBytes } from "node:crypto";
import { SpritesClient } from "@fly/sprites";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const ENABLED = process.env.OPEN_SHIP_SPRITES_CONTRACT === "1";
const TOKEN = process.env.SPRITES_TOKEN ?? "";
const SLOW = 300_000;
const MIB = 1024 * 1024;

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/**
 * A bash command that prints network-reached when the Sprite can open a TCP connection to example.com on port 443, and
 * network-blocked when it cannot. It calls no GitHub host: only test/github-contract.test.ts may call real GitHub.
 */
const NETWORK_PROBE =
	"timeout 30 bash -c 'exec 3<>/dev/tcp/example.com/443' >/dev/null 2>&1 && echo network-reached || echo network-blocked";

async function failingPullRequest(instance: TestInstance, number: number, base: Record<string, string> = {}): Promise<FakePullRequest> {
	const pr = await instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM, ...base }, head: { "src/sum.ts": BROKEN_SUM } },
	);
	instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

function onSprites(sandbox: Record<string, unknown>, env: Record<string, string>): TestInstanceOptions {
	return { config: (c) => (c.sandbox = { backend: "sprites", ...sandbox }), env: { SPRITES_TOKEN: TOKEN, ...env } };
}

/** The names of the Sprites that Open Ship made on this account. */
async function openShipSprites(): Promise<string[]> {
	const sprites = await new SpritesClient(TOKEN).listAllSprites("open-ship-");
	return sprites.map((s) => s.name);
}

describe.skipIf(!ENABLED).each(RUNTIMES)("sprites Sandbox backend contract (real Sprites) (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	/** The Open Ship Sprites that were on the account before these tests. The tests leave them alone. */
	let before: string[] = [];
	beforeAll(async () => {
		if (TOKEN) before = await openShipSprites();
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});
	// A test that fails half-way can leave its Sprite: remove each Sprite that these tests made.
	afterAll(async () => {
		if (!TOKEN) return;
		const client = new SpritesClient(TOKEN);
		for (const name of await openShipSprites()) {
			if (!before.includes(name)) await client.deleteSprite(name).catch(() => undefined);
		}
	}, SLOW);

	it(
		"prints failing with the Sprites error and exits 1 when the token is wrong",
		async () => {
			instance = await startOn({ ...onSprites({}, { SPRITES_TOKEN: "open-ship-contract/0/not-a-real-token" }), boot: false });

			const output = await instance.checkConfigOutput();

			expect(output.stdout).toMatch(/Sandbox backend sprites, environment default: failing: Sprites API error 401: /);
			expect(output.code).toBe(1);
		},
		SLOW,
	);

	it.skipIf(!TOKEN)(
		"starts and removes one Sprite in the backend check",
		async () => {
			instance = await startOn({ ...onSprites({}, {}), boot: false });

			const output = await instance.checkConfigOutput();

			expect(output.stdout).toMatch(/Sandbox backend sprites, environment default: working, git version \d/);
			expect(output.code).toBe(0);
			expect((await openShipSprites()).filter((name) => name.startsWith("open-ship-check-"))).toEqual([]);
		},
		SLOW,
	);

	it.skipIf(!TOKEN)(
		"runs a Steward round with a code bundle over 16 MiB that clones, runs a command and commits, and the Instance pushes the commit",
		async () => {
			instance = await startOn(onSprites({}, {}));
			// Random text does not compress, so the code bundle is larger than one Sprites file write.
			const pr = await failingPullRequest(instance, 71, { "assets/blob.txt": randomBytes(18 * MIB).toString("base64") });
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: `git log --oneline -1; id -un; ${NETWORK_PROBE}` });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "edit", {
				path: "src/sum.ts",
				edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
			});
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed on Sprites." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, SLOW - 30_000);

			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("network-reached") });
			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			// The round removes its Sprite when it ends.
			const left = async () => (await openShipSprites()).filter((name) => name.startsWith("open-ship-steward-") && !before.includes(name));
			for (let i = 0; i < 30 && (await left()).length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 2_000));
			expect(await left()).toEqual([]);
		},
		SLOW,
	);

	it.skipIf(!TOKEN)(
		"runs the setup script with the variables of the Sandbox environment, stops network calls with network off, and keeps the Sprites token out",
		async () => {
			instance = await startOn(
				onSprites(
					{
						environments: {
							ci: { network: "off", env: ["CI_CANARY"], setup: 'printf "setup saw %s" "$CI_CANARY" > "$HOME/setup.txt"\n' },
						},
						default_environment: "ci",
					},
					{ CI_CANARY: "canary-sprites-variable-1" },
				),
			);
			const pr = await failingPullRequest(instance, 72);
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: `cat "$HOME/setup.txt"; echo; env; ${NETWORK_PROBE}` });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked on Sprites." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, SLOW - 30_000);

			const text = seen[0]!.text;
			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false });
			expect(text).toContain("setup saw canary-sprites-variable-1");
			expect(text).toContain("CI_CANARY=canary-sprites-variable-1");
			expect(text).toContain("network-blocked");
			expect(text).not.toContain("SPRITES_TOKEN");
			expect(text).not.toContain(TOKEN);
		},
		SLOW,
	);
});

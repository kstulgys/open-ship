// The sprites Sandbox backend: the backend check of check-config on a fake Sprites API. The Instance config keys of the
// backend are in test/sandbox-settings/sprites.ts. The opt-in test against real Sprites is in test/sprites-contract.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeSprites } from "./harness/fake-sprites.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

/** An Instance config on the sprites backend with these sandbox keys, and a Sprites token in the Instance environment. */
function onSprites(
	keys: Record<string, unknown> = {},
	env: Record<string, string | undefined> = { SPRITES_TOKEN: "sprites_not_a_real_token" },
): TestInstanceOptions {
	return { config: (c) => (c.sandbox = { backend: "sprites", ...keys }), env };
}

const TOKEN = "fake-org/1/sprites-token-for-tests";

describe.each(RUNTIMES)("sprites Sandbox backend on a fake Sprites API (%s)", (runtime) => {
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

	/** An Instance config on the sprites backend that calls the fake Sprites API with `token`. */
	function onFake(keys: Record<string, unknown> = {}, env: Record<string, string> = {}, token = TOKEN): TestInstanceOptions {
		return onSprites({ sprites: { api_url: sprites.url }, ...keys }, { SPRITES_TOKEN: token, ...env });
	}

	it("check-config starts one Sprite, prints the git version that it runs, and removes it", async () => {
		instance = await startOn({ ...onFake(), boot: false });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toMatch(/Sandbox backend sprites, environment default: working, git version \d/);
		expect(output.code).toBe(0);
		expect(sprites.created).toHaveLength(1);
		expect(sprites.live()).toEqual([]);
	});

	it("check-config starts its Sprite with the deny policy when the default Sandbox environment has network: off", async () => {
		instance = await startOn({ ...onFake({ environments: { default: { network: "off" } } }), boot: false });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toMatch(/Sandbox backend sprites, environment default: working, git version \d/);
		expect(output.code).toBe(0);
		expect(sprites.policyUpdates).toEqual([
			{ sprite: sprites.created[0], policy: { rules: [{ domain: "*", action: "deny" }] }, execsBefore: 0 },
		]);
		expect(sprites.live()).toEqual([]);
	});

	it("check-config prints failing and removes the Sprite when it does not report the deny policy", async () => {
		instance = await startOn({ ...onFake({ environments: { default: { network: "off" } } }), boot: false });
		sprites.reportedPolicy = { rules: [] };

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toMatch(
			/Sandbox backend sprites, environment default: failing: The Sandbox environment default has network: off, but the sprites backend reports network on for Sandbox check-[0-9a-f]+/,
		);
		expect(output.code).toBe(1);
		expect(sprites.created).toHaveLength(1);
		expect(sprites.live()).toEqual([]);
	});

	it("check-config prints failing with the Sprites error for a wrong token", async () => {
		instance = await startOn({ ...onFake({}, {}, "fake-org/1/revoked"), boot: false });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("Sandbox backend sprites, environment default: failing: Sprites API error 401: authentication failed");
		expect(output.code).toBe(1);
		expect(sprites.created).toEqual([]);
	});
});

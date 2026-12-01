// The sprites Sandbox backend: the Instance config keys and the refusals of serve and check-config. The opt-in test
// against real Sprites is in test/sprites-contract.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeSprites } from "./harness/fake-sprites.ts";
import { TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** An Instance config on the sprites backend with these sandbox keys, and a Sprites token in the Instance environment. */
function onSprites(
	keys: Record<string, unknown> = {},
	env: Record<string, string | undefined> = { SPRITES_TOKEN: "sprites_not_a_real_token" },
): TestInstanceOptions {
	return { config: (c) => (c.sandbox = { backend: "sprites", ...keys }), env };
}

/** serve and check-config both refuse the Instance config with `message`. */
async function expectRefused(options: TestInstanceOptions, message: string): Promise<void> {
	await expect(TestInstance.start(options)).rejects.toThrow(message);
	const instance = await TestInstance.start({ ...options, boot: false });
	try {
		await expect(instance.checkConfigOutput()).rejects.toThrow(message);
	} finally {
		await instance.close();
	}
}

const NO_IMAGE = "on the sprites backend a Sandbox environment has no image, and its setup script prepares the Sprite";

describe("sprites Sandbox backend settings", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("refuses the sprites backend when the variable of the Sprites token is not set", async () => {
		await expectRefused(onSprites({}, {}), "sandbox.sprites.token_env: the environment variable SPRITES_TOKEN is not set");
		await expectRefused(
			onSprites({ sprites: { token_env: "TEAM_SPRITES_TOKEN" } }),
			"sandbox.sprites.token_env: the environment variable TEAM_SPRITES_TOKEN is not set",
		);
	});

	it("refuses an image or a template on the sprites backend", async () => {
		await expectRefused(onSprites({ image: "node:22-bookworm" }), `sandbox.image: applies only to the docker backend; ${NO_IMAGE}`);
		await expectRefused(
			onSprites({ environments: { ci: { image: "node:22-bookworm" } } }),
			`sandbox.environments.ci.image: applies only to the docker backend; ${NO_IMAGE}`,
		);
		await expectRefused(
			onSprites({ environments: { ci: { template: "open-ship-ci" } } }),
			`sandbox.environments.ci.template: applies only to the e2b backend; ${NO_IMAGE}`,
		);
	});


	it("refuses memory, cpus and e2b keys on the sprites backend, and sprites keys on another backend", async () => {
		await expectRefused(onSprites({ memory: "4g" }), "sandbox.memory: applies only to the docker backend; on the sprites backend Fly sets the size of the Sprite");
		await expectRefused(onSprites({ cpus: 2 }), "sandbox.cpus: applies only to the docker backend; on the sprites backend Fly sets the size of the Sprite");
		await expectRefused(onSprites({ e2b: { api_key_env: "E2B_API_KEY" } }), "sandbox.e2b: applies only to the e2b backend");
		await expectRefused(
			{ config: (c) => (c.sandbox = { backend: "docker", sprites: { token_env: "SPRITES_TOKEN" } }) },
			"sandbox.sprites: applies only to the sprites backend",
		);
		await expectRefused(
			{ config: (c) => (c.sandbox = { backend: "e2b", sprites: {} }), env: { E2B_API_KEY: "e2b_not_a_real_key" } },
			"sandbox.sprites: applies only to the sprites backend",
		);
	});

	it("refuses a Sandbox environment that names the Sprites token variable, on each backend", async () => {
		const message = (name: string) => `sandbox.environments.ci.env[0]: ${name} holds the Sprites token; an Instance secret never enters a Sandbox`;
		await expectRefused(onSprites({ environments: { ci: { env: ["SPRITES_TOKEN"] } } }), message("SPRITES_TOKEN"));
		await expectRefused(
			onSprites(
				{ sprites: { token_env: "TEAM_SPRITES_TOKEN" }, environments: { ci: { env: ["TEAM_SPRITES_TOKEN"] } } },
				{ TEAM_SPRITES_TOKEN: "sprites_not_a_real_token" },
			),
			message("TEAM_SPRITES_TOKEN"),
		);
		await expectRefused(
			{
				config: (c) => (c.sandbox = { backend: "local", allow_unsafe_local: true, environments: { ci: { env: ["SPRITES_TOKEN"] } } }),
				env: { SPRITES_TOKEN: "sprites_not_a_real_token" },
			},
			message("SPRITES_TOKEN"),
		);
	});

	it("shows each Sandbox environment of the sprites backend in check-config, never the token", async () => {
		instance = await TestInstance.start({
			...onSprites({ environments: { ci: { setup: "npm ci\n", network: "off" } } }),
			boot: false,
		});

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output.stdout).toContain("Sandbox environment default (the default): base Sprite, network on, no variables, no setup script");
		expect(output.stdout).toContain("Sandbox environment ci: base Sprite, network off, no variables, a setup script");
		expect(output.stdout).toContain("Sandbox backend sprites: not checked (--skip-sandbox)");
		expect(output.stdout).not.toContain("sprites_not_a_real_token");
		expect(output.code).toBe(0);
	});
});

const TOKEN = "fake-org/1/sprites-token-for-tests";

describe("sprites Sandbox backend on a fake Sprites API", () => {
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
		instance = await TestInstance.start({ ...onFake(), boot: false });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toMatch(/Sandbox backend sprites, environment default: working, git version \d/);
		expect(output.code).toBe(0);
		expect(sprites.created).toHaveLength(1);
		expect(sprites.live()).toEqual([]);
	});

	it("check-config starts its Sprite with the deny policy when the default Sandbox environment has network: off", async () => {
		instance = await TestInstance.start({ ...onFake({ environments: { default: { network: "off" } } }), boot: false });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toMatch(/Sandbox backend sprites, environment default: working, git version \d/);
		expect(output.code).toBe(0);
		expect(sprites.policyUpdates).toEqual([
			{ sprite: sprites.created[0], policy: { rules: [{ domain: "*", action: "deny" }] }, execsBefore: 0 },
		]);
		expect(sprites.live()).toEqual([]);
	});

	it("check-config prints failing and removes the Sprite when it does not report the deny policy", async () => {
		instance = await TestInstance.start({ ...onFake({ environments: { default: { network: "off" } } }), boot: false });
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
		instance = await TestInstance.start({ ...onFake({}, {}, "fake-org/1/revoked"), boot: false });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("Sandbox backend sprites, environment default: failing: Sprites API error 401: authentication failed");
		expect(output.code).toBe(1);
		expect(sprites.created).toEqual([]);
	});
});

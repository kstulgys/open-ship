// The e2b Sandbox backend: the Instance config keys and the refusals of serve and check-config. The opt-in test against
// real E2B is in test/e2b-contract.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** An Instance config on the e2b backend with these sandbox keys, and an E2B key in the Instance environment. */
function onE2b(keys: Record<string, unknown> = {}, env: Record<string, string | undefined> = { E2B_API_KEY: "e2b_not_a_real_key" }): TestInstanceOptions {
	return { config: (c) => (c.sandbox = { backend: "e2b", ...keys }), env };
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

describe("e2b Sandbox backend settings", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("refuses an image in a Sandbox environment on the e2b backend", async () => {
		await expectRefused(
			onE2b({ environments: { ci: { image: "node:22-bookworm" } } }),
			"sandbox.environments.ci.image: applies only to the docker backend; on the e2b backend a Sandbox environment names a template",
		);
		await expectRefused(
			onE2b({ image: "node:22-bookworm" }),
			"sandbox.image: applies only to the docker backend; on the e2b backend a Sandbox environment names a template",
		);
	});

	it("refuses a template in a Sandbox environment on the docker backend", async () => {
		await expectRefused(
			{ config: (c) => (c.sandbox = { backend: "docker", environments: { ci: { template: "open-ship-ci" } } }) },
			"sandbox.environments.ci.template: applies only to the e2b backend; on the docker backend a Sandbox environment names an image",
		);
	});

	it("refuses the e2b backend when the variable of the E2B key is not set", async () => {
		await expectRefused(onE2b({}, {}), "sandbox.e2b.api_key_env: the environment variable E2B_API_KEY is not set");
		await expectRefused(
			onE2b({ e2b: { api_key_env: "TEAM_E2B_KEY" } }),
			"sandbox.e2b.api_key_env: the environment variable TEAM_E2B_KEY is not set",
		);
	});

	it("refuses a Sandbox environment that names the E2B key variable, on each backend", async () => {
		const message = (name: string) => `sandbox.environments.ci.env[0]: ${name} holds the E2B API key; an Instance secret never enters a Sandbox`;
		await expectRefused(onE2b({ environments: { ci: { env: ["E2B_API_KEY"] } } }), message("E2B_API_KEY"));
		await expectRefused(
			onE2b({ e2b: { api_key_env: "TEAM_E2B_KEY" }, environments: { ci: { env: ["TEAM_E2B_KEY"] } } }, { TEAM_E2B_KEY: "e2b_not_a_real_key" }),
			message("TEAM_E2B_KEY"),
		);
		await expectRefused(
			{
				config: (c) => (c.sandbox = { backend: "local", allow_unsafe_local: true, environments: { ci: { env: ["E2B_API_KEY"] } } }),
				env: { E2B_API_KEY: "e2b_not_a_real_key" },
			},
			message("E2B_API_KEY"),
		);
	});

	it("refuses memory and cpus on the e2b backend, and e2b keys on another backend", async () => {
		await expectRefused(onE2b({ memory: "4g" }), "sandbox.memory: applies only to the docker backend; on the e2b backend the E2B template sets it");
		await expectRefused(onE2b({ cpus: 2 }), "sandbox.cpus: applies only to the docker backend; on the e2b backend the E2B template sets it");
		await expectRefused(
			{ config: (c) => (c.sandbox = { backend: "docker", e2b: { domain: "e2b.example.com" } }) },
			"sandbox.e2b: applies only to the e2b backend",
		);
	});

	it("shows the template of each Sandbox environment and the E2B domain in check-config, never the key", async () => {
		instance = await TestInstance.start({
			...onE2b({ e2b: { domain: "e2b.example.com" }, environments: { ci: { template: "open-ship-ci", network: "off" } } }),
			boot: false,
		});

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output.stdout).toContain("Sandbox environment default (the default): template base, network on, no variables, no setup script");
		expect(output.stdout).toContain("Sandbox environment ci: template open-ship-ci, network off, no variables, no setup script");
		expect(output.stdout).toContain("Sandbox backend e2b on e2b.example.com: not checked (--skip-sandbox)");
		expect(output.stdout).not.toContain("e2b_not_a_real_key");
		expect(output.code).toBe(0);
	});
});

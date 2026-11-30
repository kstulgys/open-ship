// The remote Sandbox backend: the Instance config keys, the refusals of serve and check-config, the backend check and
// the destroy by id on the fake Sandbox service of test/harness/fake-remote-sandboxes.ts. The opt-in test against a real service is in
// test/remote-contract.test.ts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SandboxSettings } from "../src/instance-config/instance-config.ts";
import { createSandboxBackend } from "../src/sandbox/sandbox.ts";
import { FakeRemoteSandboxes } from "./harness/fake-remote-sandboxes.ts";
import { TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

const URL = "https://sandboxes.example.com";

/** An Instance config on the remote backend with these sandbox keys, and a token of the service in the Instance environment. */
function onRemote(
	keys: Record<string, unknown> = { remote: { url: URL } },
	env: Record<string, string | undefined> = { REMOTE_SANDBOX_TOKEN: "remote_not_a_real_token" },
): TestInstanceOptions {
	return { config: (c) => (c.sandbox = { backend: "remote", ...keys }), env };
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

const NO_IMAGE = "on the remote backend a Sandbox environment has no image, and its setup script prepares the Sandbox";

describe("remote Sandbox backend settings", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("refuses the remote backend with no URL, a URL that is not http or https, or an unset token variable", async () => {
		await expectRefused(onRemote({}), "sandbox.remote.url: is required on the remote backend: the base URL of the Sandbox service");
		await expectRefused(onRemote({ remote: { url: "ftp://sandboxes.example.com" } }), "sandbox.remote.url: must be an http or https URL");
		await expectRefused(onRemote({ remote: { url: URL } }, {}), "sandbox.remote.token_env: the environment variable REMOTE_SANDBOX_TOKEN is not set");
		await expectRefused(
			onRemote({ remote: { url: URL, token_env: "TEAM_SANDBOX_TOKEN" } }),
			"sandbox.remote.token_env: the environment variable TEAM_SANDBOX_TOKEN is not set",
		);
	});

	it("refuses an image, a template, memory and cpus on the remote backend, and remote keys on another backend", async () => {
		await expectRefused(onRemote({ remote: { url: URL }, image: "node:22-bookworm" }), `sandbox.image: applies only to the docker backend; ${NO_IMAGE}`);
		await expectRefused(
			onRemote({ remote: { url: URL }, environments: { ci: { template: "open-ship-ci" } } }),
			`sandbox.environments.ci.template: applies only to the e2b backend; ${NO_IMAGE}`,
		);
		await expectRefused(
			onRemote({ remote: { url: URL }, memory: "4g" }),
			"sandbox.memory: applies only to the docker backend; on the remote backend the Sandbox service sets the size of the Sandbox",
		);
		await expectRefused(
			{ config: (c) => (c.sandbox = { backend: "docker", remote: { url: URL } }) },
			"sandbox.remote: applies only to the remote backend",
		);
	});

	it("refuses a Sandbox environment that names the token variable of the service, on each backend", async () => {
		const message = (name: string) => `sandbox.environments.ci.env[0]: ${name} holds the remote Sandbox token; an Instance secret never enters a Sandbox`;
		await expectRefused(onRemote({ remote: { url: URL }, environments: { ci: { env: ["REMOTE_SANDBOX_TOKEN"] } } }), message("REMOTE_SANDBOX_TOKEN"));
		await expectRefused(
			onRemote(
				{ remote: { url: URL, token_env: "TEAM_SANDBOX_TOKEN" }, environments: { ci: { env: ["TEAM_SANDBOX_TOKEN"] } } },
				{ TEAM_SANDBOX_TOKEN: "remote_not_a_real_token" },
			),
			message("TEAM_SANDBOX_TOKEN"),
		);
		await expectRefused(
			{
				config: (c) => (c.sandbox = { backend: "local", allow_unsafe_local: true, environments: { ci: { env: ["REMOTE_SANDBOX_TOKEN"] } } }),
				env: { REMOTE_SANDBOX_TOKEN: "remote_not_a_real_token" },
			},
			message("REMOTE_SANDBOX_TOKEN"),
		);
	});

	it("shows the service and each Sandbox environment in check-config, never the token", async () => {
		instance = await TestInstance.start({
			...onRemote({ remote: { url: URL }, environments: { ci: { setup: "npm ci\n", network: "off" } } }),
			boot: false,
		});

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output.stdout).toContain("Sandbox environment default (the default): base Sandbox of the service, network on, no variables, no setup script");
		expect(output.stdout).toContain("Sandbox environment ci: base Sandbox of the service, network off, no variables, a setup script");
		expect(output.stdout).toContain(`Sandbox backend remote on ${URL}: not checked (--skip-sandbox)`);
		expect(output.stdout).toContain("Repo config key steward.sandbox_size: the remote backend sends it to the Sandbox service as size");
		expect(output.stdout).not.toContain("remote_not_a_real_token");
		expect(output.code).toBe(0);
	});
});

const TOKEN = "remote-sandbox-token-for-tests";

describe("remote Sandbox backend check on a fake Sandbox service", () => {
	let instance: TestInstance | undefined;
	let service: FakeRemoteSandboxes;
	beforeEach(async () => {
		service = await FakeRemoteSandboxes.start(TOKEN);
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await service.close();
	});

	function onFake(keys: Record<string, unknown> = {}, token = TOKEN): TestInstanceOptions {
		return onRemote({ remote: { url: service.url }, ...keys }, { REMOTE_SANDBOX_TOKEN: token });
	}

	it("check-config creates one Sandbox, prints the git version that it runs, and destroys it", async () => {
		instance = await TestInstance.start({ ...onFake(), boot: false });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toMatch(/Sandbox backend remote on http:\/\/127\.0\.0\.1:\d+, environment default: working, git version \d/);
		expect(output.code).toBe(0);
		expect(service.created).toEqual([
			{ id: expect.stringMatching(/^check-[0-9a-f]+$/), environment: { name: "default", setup: null, network: "on", env: {} } },
		]);
		expect(service.live()).toEqual([]);
	});

	it("check-config sends network off, and prints failing and destroys the Sandbox when the service does not report it", async () => {
		instance = await TestInstance.start({ ...onFake({ environments: { default: { network: "off" } } }), boot: false });
		service.reportedNetwork = "on";

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("environment default: failing: network: off, but the Sandbox service reports network on");
		expect(output.code).toBe(1);
		expect(service.created.map((c) => c.environment.network)).toEqual(["off"]);
		expect(service.execs).toEqual([]);
		expect(service.live()).toEqual([]);
	});

	it("check-config prints failing with the error of the service for a wrong token", async () => {
		instance = await TestInstance.start({ ...onFake({}, "revoked-token"), boot: false });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toContain("environment default: failing: Remote Sandbox API error 401: authentication failed");
		expect(output.code).toBe(1);
		expect(service.created).toEqual([]);
	});
});

describe("remote Sandbox backend destroy by id on a fake Sandbox service", () => {
	let service: FakeRemoteSandboxes;
	let dataDir: string;
	beforeEach(async () => {
		service = await FakeRemoteSandboxes.start(TOKEN);
		dataDir = await mkdtemp(join(tmpdir(), "open-ship-remote-"));
	});
	afterEach(async () => {
		await service.close();
		await rm(dataDir, { recursive: true, force: true });
	});

	function settings(): SandboxSettings {
		return {
			backend: "remote",
			allowUnsafeLocal: false,
			environments: new Map([["default", { name: "default", image: "", template: "", setup: undefined, env: {}, network: "on" }]]),
			defaultEnvironment: "default",
			repoEnvironments: false,
			repoSecrets: {},
			memory: undefined,
			cpus: undefined,
			dockerHost: undefined,
			e2b: undefined,
			sprites: undefined,
			remote: { url: service.url, tokenEnv: "REMOTE_SANDBOX_TOKEN", token: TOKEN },
		};
	}

	it("destroys a Sandbox of an environment that this process does not know, and does nothing when the Sandbox does not exist", async () => {
		// An earlier Instance process made this Sandbox for a Repo environment.
		await service.add("steward-repo-environment", { name: "repo.0123456789abcdef", setup: "true", network: "off", env: {} });
		const backend = createSandboxBackend(settings(), dataDir);

		await backend.destroy("steward-repo-environment");
		expect(service.live()).toEqual([]);
		expect(service.destroyed).toEqual(["steward-repo-environment"]);

		await backend.destroy("steward-repo-environment");
		expect(service.destroyed).toEqual(["steward-repo-environment"]);
	});
});

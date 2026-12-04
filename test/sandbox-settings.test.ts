// The Instance config keys of each Sandbox backend, as `serve` and `check-config` read them. Each backend has a file in
// test/sandbox-settings/ with its keys and texts, and every backend proves the same rules: its valid config, its
// refusals, its secret variables and what `check-config` prints for it. The backend checks and the protocol calls on the
// fake services are in the test file of each backend.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SandboxSettingsOf } from "../src/instance-config/instance-config.ts";
import { backendDefinition } from "../src/sandbox/backends.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";
import { expectRefused, on, type SettingsCase } from "./sandbox-settings/settings-case.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const FOLDER = join(import.meta.dirname, "sandbox-settings");
const cases: SettingsCase[] = await Promise.all(
	readdirSync(FOLDER)
		.filter((file) => file.endsWith(".ts") && file !== "settings-case.ts")
		.sort()
		.map(async (file) => ((await import(join(FOLDER, file))) as { settingsCase: SettingsCase }).settingsCase),
);
const local = cases.find((c) => c.backend === "local")!;
/** The keys that set the size of a Sandbox on the docker backend. */
const SIZE_KEYS = ["memory", "cpus"];
const CANARY = "canary-sandbox-value-1";

describe.each(cases)("Sandbox settings of the $backend backend", (settings) => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** A valid config with the default environment and an environment `ci` with network off and one variable. */
	function valid() {
		const custom = settings.startsFrom.custom;
		const ci = { ...(custom && { [custom.key]: custom.value }), network: "off", env: ["CANARY_VALUE"] };
		return on(settings, { environments: { ci } }, { CANARY_VALUE: CANARY });
	}

	it("accepts a valid config, and check-config shows the backend, what each environment starts from and the size line", async () => {
		instance = await startOn(valid());
		await instance.close();
		instance = await startOn({ ...valid(), boot: false });

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		const custom = settings.startsFrom.custom?.shows ?? settings.startsFrom.shows;
		expect(output.stdout).toContain(`Sandbox environment default (the default): ${settings.startsFrom.shows}, network on, no variables, no setup script`);
		expect(output.stdout).toContain(`Sandbox environment ci: ${custom}, network off, variables CANARY_VALUE, no setup script`);
		expect(output.stdout).toContain(`${settings.backendLine}: not checked (--skip-sandbox)`);
		expect(output.stdout).toContain(settings.sizeLine);
		for (const value of [CANARY, ...Object.values(settings.env)]) expect(output.stdout + output.stderr).not.toContain(value);
		expect(output.code).toBe(0);
	});

	it("check-config prints the warnings that serve logs at boot", async () => {
		instance = await startOn(valid());
		const logs = instance.logs.join("\n");
		await instance.close();
		instance = await startOn({ ...valid(), boot: false });

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		for (const warning of settings.warnings) {
			expect(logs).toContain(warning);
			expect(output.stdout).toContain(warning);
		}
		if (settings.warnings.length === 0) expect(output.stdout).not.toContain("WARNING");
	});

	it("refuses a config that misses a required key or sets no secret variable", async () => {
		for (const missing of settings.missing) {
			const options = on(settings, missing.keys, missing.env);
			await expectRefused(options, missing.message);
		}
	});

	it("refuses each key of the backend on every other backend", async () => {
		for (const other of cases.filter((c) => c !== settings)) {
			for (const [key, value] of Object.entries(settings.ownedKeys)) {
				if (SIZE_KEYS.includes(key) && other.sizedBy === undefined) continue;
				const size = SIZE_KEYS.includes(key) ? `; on the ${other.backend} backend ${other.sizedBy}` : "";
				await expectRefused(on(other, { [key]: value }), `sandbox.${key}: applies only to the ${settings.backend} backend${size}`);
			}
		}
	});

	it("refuses a start-from key that the backend does not read", async () => {
		for (const { key, message } of settings.unreadStartsFrom) {
			await expectRefused(on(settings, { environments: { ci: { [key]: "x" } } }), `sandbox.environments.ci.${key}: ${message}`);
			if (key === "image") await expectRefused(on(settings, { image: "x" }), `sandbox.image: ${message}`);
		}
	});

	it.skipIf(settings.sizedBy === undefined)("refuses memory and cpus with what sets the size on the backend", async () => {
		for (const [key, value] of [["memory", "4g"], ["cpus", 2]] as const) {
			await expectRefused(
				on(settings, { [key]: value }),
				`sandbox.${key}: applies only to the docker backend; on the ${settings.backend} backend ${settings.sizedBy}`,
			);
		}
	});

	it("refuses each secret variable of the backend in a Sandbox environment, on its own backend and on the local backend", async () => {
		for (const secret of settings.secrets) {
			const message = `sandbox.environments.ci.env[0]: ${secret.name} holds ${secret.what}; an Instance secret never enters a Sandbox`;
			for (const backend of new Set([settings, local])) {
				await expectRefused(on(backend, { ...secret.keys, environments: { ci: { env: [secret.name] } } }, { [secret.name]: "not-a-real-secret" }), message);
			}
		}
	});
});

describe.each(RUNTIMES)("the sandbox mapping (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("names every allowed key of sandbox, in the order of the text before backend definitions", async () => {
		const docker = cases.find((c) => c.backend === "docker")!;
		await expectRefused(
			on(docker, { imgae: "acme/ci:2" }),
			"sandbox.imgae: unknown key (allowed: backend, allow_unsafe_local, image, memory, cpus, environments, default_environment, " +
				"repo_environments, repo_secrets, docker_host, docker_cert_dir, docker_ssh_key_file, e2b, sprites, remote)",
		);
	});
});


/**
 * The compiler matches each backend definition with the settings of its own backend. `bun run typecheck` checks this
 * function, and no test calls it.
 */
export function definitionTypes(e2b: SandboxSettingsOf<"e2b">): void {
	backendDefinition("e2b").driver(e2b, "/data");
	// @ts-expect-error The docker definition does not take the settings of the e2b backend.
	backendDefinition("docker").driver(e2b, "/data");
	// @ts-expect-error The docker definition does not take the settings of the e2b backend.
	backendDefinition("docker").where(e2b);
}

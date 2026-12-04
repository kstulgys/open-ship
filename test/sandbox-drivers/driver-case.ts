// What the Sandbox lifecycle suite (test/sandbox-lifecycle.test.ts) needs from one Sandbox driver. Each driver has its
// own file in this folder that exports `driverCase`, and the suite runs every file it finds here.
import type { SandboxBackendSettings, SandboxEnvironment, SandboxSettings } from "../../src/instance-config/instance-config.ts";
import type { SandboxBackend } from "../../src/sandbox/sandbox.ts";

export interface DriverFixture {
	/** A new Sandbox backend on the same platform, as the Instance has after a restart. */
	backend(): SandboxBackend;
	/** The ids of the Sandboxes that are on the backend now, sorted. */
	live(): Promise<string[]>;
	/** Make a Sandbox with this id that has no ready marker, as a crash in the middle of `create` leaves it. */
	addHalfMade(id: string): Promise<void>;
	/** From now on, the platform reports the network on for every Sandbox. Only for a driver that enforces the network. */
	reportNetworkOn(): void;
	/** From now on, the platform holds at most `count` Sandboxes. Absent for a platform with no Sandbox limit. */
	limitSandboxes?(count: number): void;
	dispose(): Promise<void>;
}

export interface DriverCase {
	readonly name: string;
	/** Whether the backend can turn the network off. The suite skips the network read-back cases on one that cannot. */
	readonly enforcesNetwork: boolean;
	setup(): Promise<DriverFixture>;
}

/** A Sandbox environment for the suite. */
export function environment(overrides: Partial<SandboxEnvironment> = {}): SandboxEnvironment {
	return { name: "default", from: "debian:12", setup: undefined, env: {}, network: "on", ...overrides };
}

/**
 * Sandbox settings with one `default` environment: of the docker backend with no limits, of the local backend, or with
 * the settings of another backend.
 */
export function sandboxSettings(backend: "docker" | "local" | SandboxBackendSettings): SandboxSettings {
	const part: SandboxBackendSettings =
		backend === "docker"
			? { backend, docker: { memory: undefined, cpus: undefined, host: undefined } }
			: backend === "local"
				? { backend }
				: backend;
	return { environments: new Map([["default", environment()]]), defaultEnvironment: "default", repoEnvironments: false, repoSecrets: {}, ...part };
}

// What the Sandbox lifecycle suite (test/sandbox-lifecycle.test.ts) needs from one Sandbox driver. Each driver has its
// own file in this folder that exports `driverCase`, and the suite runs every file it finds here.
import type { SandboxEnvironment, SandboxSettings } from "../../src/instance-config/instance-config.ts";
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
	return { name: "default", image: "debian:12", template: "", setup: undefined, env: {}, network: "on", ...overrides };
}

/** Sandbox settings of `backend` with one `default` environment. A driver case can change the settings of its backend. */
export function sandboxSettings(backend: SandboxSettings["backend"], overrides: Partial<SandboxSettings> = {}): SandboxSettings {
	return {
		backend,
		allowUnsafeLocal: backend === "local",
		environments: new Map([["default", environment()]]),
		defaultEnvironment: "default",
		repoEnvironments: false,
		repoSecrets: {},
		memory: undefined,
		cpus: undefined,
		dockerHost: undefined,
		e2b: undefined,
		sprites: undefined,
		remote: undefined,
		...overrides,
	};
}

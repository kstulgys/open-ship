// The remote driver on the fake Sandbox service (test/harness/fake-remote-sandboxes.ts). The fake runs each command on
// the test host and cannot turn the network off, so its network read-back reports the network that a test sets. The
// driver waits on a clock that skips each wait, so a create that the service refuses with 429 fails after its
// 30 minutes at once.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "../../src/durable/durable.ts";
import { createSandboxBackend } from "../../src/sandbox/sandbox.ts";
import { FakeRemoteSandboxes } from "../harness/fake-remote-sandboxes.ts";
import { type DriverCase, sandboxSettings } from "./driver-case.ts";

const TOKEN = "remote-sandbox-token-for-the-suite";

/** A clock that moves to the end of each wait at once. */
function skippingClock(): Clock {
	let skipped = 0;
	return {
		now: () => Date.now() + skipped,
		setTimer(callback, delayMs) {
			skipped += delayMs;
			setImmediate(callback);
			return undefined;
		},
	};
}

export const driverCase: DriverCase = {
	name: "remote",
	enforcesNetwork: true,
	async setup() {
		const service = await FakeRemoteSandboxes.start(TOKEN);
		const dataDir = await mkdtemp(join(tmpdir(), "open-ship-remote-"));
		const settings = sandboxSettings({ backend: "remote", remote: { url: service.url, tokenEnv: "REMOTE_SANDBOX_TOKEN", token: TOKEN } });
		return {
			backend: () => createSandboxBackend(settings, dataDir, skippingClock()),
			live: async () => service.live().sort(),
			addHalfMade: async (id) => {
				await service.add(id, { name: "default", setup: null, network: "on", env: {} });
			},
			reportNetworkOn: () => {
				service.reportedNetwork = "on";
			},
			limitSandboxes: (count) => {
				service.sandboxLimit = count;
			},
			dispose: async () => {
				await service.close();
				await rm(dataDir, { recursive: true, force: true });
			},
		};
	},
};

// The e2b driver on the fake E2B of test/harness/fake-e2b.ts. Each E2B Sandbox is a folder on the test host, and the
// fake runs each command and the pi-env daemon there.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { e2bDriver } from "../../src/sandbox/e2b.ts";
import { sandboxLifecycle } from "../../src/sandbox/lifecycle.ts";
import { FakeE2b } from "../harness/fake-e2b.ts";
import type { DriverCase } from "./driver-case.ts";

const API_KEY = "e2b_fake_key_for_the_suite";

export const driverCase: DriverCase = {
	name: "e2b",
	enforcesNetwork: true,
	async setup() {
		const e2b = await FakeE2b.start(API_KEY);
		const dataDir = await mkdtemp(join(tmpdir(), "open-ship-e2b-"));
		const settings = { apiKeyEnv: "E2B_API_KEY", apiKey: API_KEY, domain: undefined };
		return {
			backend: () => sandboxLifecycle(e2bDriver(settings, dataDir, e2b.platform)),
			live: async () => e2b.live(),
			addHalfMade: (id) => e2b.addHalfMade(id),
			reportNetworkOn: () => {
				e2b.reportInternet = true;
			},
			limitSandboxes: (count) => {
				e2b.sandboxLimit = count;
			},
			dispose: async () => {
				await e2b.dispose();
				await rm(dataDir, { recursive: true, force: true });
			},
		};
	},
};

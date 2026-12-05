// The in-memory driver: the Sandbox lifecycle over a platform that a test controls (test/harness/in-memory-sandboxes.ts).
import { sandboxLifecycle } from "../../src/sandbox/lifecycle.ts";
import { InMemorySandboxes } from "../harness/in-memory-sandboxes.ts";
import type { DriverCase } from "./driver-case.ts";

export const driverCase: DriverCase = {
	name: "in-memory",
	enforcesNetwork: true,
	async setup() {
		const platform = await InMemorySandboxes.create();
		return {
			backend: () => sandboxLifecycle(platform.driver()),
			live: async () => platform.live(),
			addHalfMade: (id) => platform.addHalfMade(id),
			reportNetworkOn: () => {
				platform.reportedNetwork = "on";
			},
			limitSandboxes: (count) => {
				platform.sandboxLimit = count;
			},
			dispose: () => platform.dispose(),
		};
	},
};

// The local driver: Sandboxes are folders in `<data folder>/sandboxes` on the test host. It cannot turn the network
// off, so the suite skips the network read-back cases on it.
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandboxBackend } from "../../src/sandbox/sandbox.ts";
import { type DriverCase, sandboxSettings } from "./driver-case.ts";

export const driverCase: DriverCase = {
	name: "local",
	enforcesNetwork: false,
	async setup() {
		const dataDir = await mkdtemp(join(tmpdir(), "open-ship-local-"));
		const root = join(dataDir, "sandboxes");
		return {
			backend: () => createSandboxBackend(sandboxSettings("local"), dataDir),
			live: async () => (await readdir(root).catch(() => [])).sort(),
			addHalfMade: async (id) => {
				await mkdir(join(root, id, "workspace"), { recursive: true });
			},
			reportNetworkOn: () => {
				throw new Error("The local backend cannot turn the network off");
			},
			dispose: () => rm(dataDir, { recursive: true, force: true }),
		};
	},
};

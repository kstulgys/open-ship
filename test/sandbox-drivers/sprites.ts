// The sprites driver on the fake Sprites API (test/harness/fake-sprites.ts). The Sprite of Sandbox `id` is
// `open-ship-<id>`, and the fake runs each command on the test host.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandboxBackend } from "../../src/sandbox/sandbox.ts";
import { FakeSprites } from "../harness/fake-sprites.ts";
import { type DriverCase, sandboxSettings } from "./driver-case.ts";

const TOKEN = "fake-org/1/sprites-token-for-the-suite";
const PREFIX = "open-ship-";

export const driverCase: DriverCase = {
	name: "sprites",
	enforcesNetwork: true,
	async setup() {
		const sprites = await FakeSprites.start(TOKEN);
		const dataDir = await mkdtemp(join(tmpdir(), "open-ship-sprites-"));
		const settings = sandboxSettings({ backend: "sprites", sprites: { tokenEnv: "SPRITES_TOKEN", token: TOKEN, apiUrl: sprites.url } });
		return {
			backend: () => createSandboxBackend(settings, dataDir),
			live: async () => sprites.live().map((name) => name.slice(PREFIX.length)).sort(),
			addHalfMade: async (id) => {
				await sprites.add(`${PREFIX}${id}`);
			},
			reportNetworkOn: () => {
				// The empty policy means no limit on Sprites.
				sprites.reportedPolicy = { rules: [] };
			},
			limitSandboxes: (count) => {
				sprites.spriteLimit = count;
			},
			dispose: async () => {
				await sprites.close();
				await rm(dataDir, { recursive: true, force: true });
			},
		};
	},
};

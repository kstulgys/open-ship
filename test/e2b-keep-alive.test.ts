// The e2b Sandbox backend keeps an E2B Sandbox alive while a Steward round uses it, and destroys a Sandbox by its id. A
// fake E2B SDK stands in for the E2B API, so the test sees each timeout that the backend sets and each kill.
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxSettings } from "../src/instance-config/instance-config.ts";
import { e2bBackend } from "../src/sandbox/e2b.ts";

const e2b = vi.hoisted(() => {
	const timeouts: number[] = [];
	const terminals: number[] = [];
	const killed: string[] = [];
	const sandboxes = new Map<string, FakeSandbox>();
	class FakeSandbox {
		readonly sandboxId = `fake-${sandboxes.size + 1}`;
		readonly metadata: Record<string, string>;
		constructor(metadata: Record<string, string>) {
			this.metadata = metadata;
		}
		readonly commands = {
			run: async (command: string) => ({ exitCode: 0, stdout: command.includes("uname") ? "x86_64\n" : "", stderr: "" }),
		};
		readonly files = { write: async () => undefined, read: async () => new Uint8Array() };
		readonly pty = {
			create: async () => {
				terminals.push(1);
				return { pid: terminals.length, wait: () => new Promise(() => undefined) };
			},
			sendInput: async () => undefined,
			kill: async () => undefined,
		};
		async setTimeout(ms: number) {
			timeouts.push(ms);
		}
		async getInfo() {
			return { metadata: this.metadata };
		}
		async kill() {}
		static async create(_template: string, opts: { metadata: Record<string, string> }) {
			const sandbox = new FakeSandbox(opts.metadata);
			sandboxes.set(sandbox.sandboxId, sandbox);
			return sandbox;
		}
		static async connect(id: string) {
			return sandboxes.get(id)!;
		}
		static list(opts: { query?: { metadata?: Record<string, string> } }) {
			const wanted = Object.entries(opts.query?.metadata ?? {});
			const found = [...sandboxes.values()].filter((s) => wanted.every(([k, v]) => s.metadata[k] === v));
			return { nextItems: async () => found.map((s) => ({ sandboxId: s.sandboxId, metadata: s.metadata })) };
		}
		static async kill(id: string) {
			killed.push(id);
			return sandboxes.delete(id);
		}
	}
	class CommandExitError extends Error {}
	return { timeouts, terminals, killed, sandboxes, Sandbox: FakeSandbox, CommandExitError };
});
vi.mock("e2b", () => ({ Sandbox: e2b.Sandbox, CommandExitError: e2b.CommandExitError }));

const HOUR = 60 * 60 * 1000;
const ENVIRONMENT = { name: "default", image: "", template: "base", setup: undefined, env: {}, network: "on" } as const;
const SETTINGS: SandboxSettings = {
	backend: "e2b",
	allowUnsafeLocal: false,
	environments: new Map([["default", ENVIRONMENT]]),
	defaultEnvironment: "default",
	repoEnvironments: false,
	repoSecrets: {},
	memory: undefined,
	cpus: undefined,
	dockerHost: undefined,
	e2b: { apiKeyEnv: "E2B_API_KEY", apiKey: "e2b_not_a_real_key", domain: undefined },
	sprites: undefined,
	remote: undefined,
};

describe("e2b Sandbox lifetime", () => {
	let dataDir: string;
	beforeEach(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "open-ship-e2b-"));
		e2b.timeouts.length = 0;
		e2b.terminals.length = 0;
		e2b.killed.length = 0;
		e2b.sandboxes.clear();
	});
	afterEach(async () => {
		vi.useRealTimers();
		await rm(dataDir, { recursive: true, force: true });
	});

	async function created() {
		const backend = e2bBackend(SETTINGS, dataDir);
		const sandbox = await backend.create({ id: "round-1", bundle: new Uint8Array(), branch: "fix", sha: "a".repeat(40), environment: SETTINGS.environments.get("default")! });
		return sandbox;
	}

	it("extends the E2B timeout when a command runs later in the round", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const sandbox = await created();
		const before = e2b.timeouts.length;

		vi.setSystemTime(Date.now() + 50 * 60 * 1000);
		await sandbox.run(["git", "status"]);

		expect(e2b.timeouts.slice(before)).toEqual([HOUR]);
	});

	it("extends the E2B timeout while a pi-env session is open, and stops when it closes", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const sandbox = await created();
		if (sandbox.target.kind !== "daemon") throw new Error("The e2b backend gives a daemon target");
		const socket = connect(sandbox.target.command.at(-1)!);
		socket.write("serve --token 0a1b\n");
		await vi.waitFor(() => expect(e2b.terminals).toHaveLength(1));
		const before = e2b.timeouts.length;

		await vi.advanceTimersByTimeAsync(2 * HOUR);
		const during = e2b.timeouts.length - before;
		expect(during).toBeGreaterThanOrEqual(2);
		expect(e2b.timeouts.slice(before).every((ms) => ms === HOUR)).toBe(true);

		await new Promise<void>((resolve) => socket.end(resolve));
		socket.destroy();
		await vi.waitFor(async () => {
			const after = e2b.timeouts.length;
			await vi.advanceTimersByTimeAsync(2 * HOUR);
			expect(e2b.timeouts.length).toBe(after);
		});
	});

	it("destroys the E2B Sandbox of a Sandbox id that another process made, and does nothing when there is none", async () => {
		const sandbox = await created();
		const id = [...e2b.sandboxes.keys()][0]!;
		expect(sandbox.id).toBe("round-1");

		// After a restart: a backend that did not make the Sandbox.
		const backend = e2bBackend(SETTINGS, dataDir);
		await backend.destroy("round-1");
		expect(e2b.sandboxes.size).toBe(0);
		expect(e2b.killed).toEqual([id]);

		await backend.destroy("round-1");
		expect(e2b.killed).toEqual([id]);
	});
});

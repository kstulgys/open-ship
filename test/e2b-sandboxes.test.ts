// The e2b Sandbox backend on a fake E2B SDK, which stands in for the E2B API. The test sees each E2B Sandbox that the
// backend makes, with its metadata, internet access and files, each timeout that the backend sets, and each kill. The
// opt-in test against real E2B is in test/e2b-contract.test.ts.
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxEnvironment, SandboxSettings } from "../src/instance-config/instance-config.ts";
import { createSandboxBackend } from "../src/sandbox/sandbox.ts";

const e2b = vi.hoisted(() => {
	const timeouts: number[] = [];
	const terminals: number[] = [];
	const killed: string[] = [];
	const sandboxes = new Map<string, FakeSandbox>();
	/** When true, E2B reports internet access for every Sandbox, whatever the create call asked for. */
	const internet = { always: false };
	class FileNotFoundError extends Error {}
	type CreateOptions = { metadata: Record<string, string>; allowInternetAccess?: boolean };
	class FakeSandbox {
		readonly sandboxId = `fake-${sandboxes.size + 1}`;
		readonly options: CreateOptions;
		readonly stored = new Map<string, Uint8Array>();
		constructor(options: CreateOptions) {
			this.options = options;
		}
		readonly commands = {
			run: async (command: string) => ({ exitCode: 0, stdout: command.includes("uname") ? "x86_64\n" : "", stderr: "" }),
		};
		readonly files = {
			write: async (path: string, bytes: Uint8Array) => {
				this.stored.set(path, bytes);
			},
			read: async (path: string) => {
				const bytes = this.stored.get(path);
				if (!bytes) throw new FileNotFoundError(`${path} not found`);
				return bytes;
			},
		};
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
			return {
				sandboxId: this.sandboxId,
				metadata: this.options.metadata,
				allowInternetAccess: internet.always ? true : this.options.allowInternetAccess,
			};
		}
		async kill() {
			killed.push(this.sandboxId);
			sandboxes.delete(this.sandboxId);
		}
		static async create(_template: string, options: CreateOptions) {
			const sandbox = new FakeSandbox(options);
			sandboxes.set(sandbox.sandboxId, sandbox);
			return sandbox;
		}
		static async connect(id: string) {
			const sandbox = sandboxes.get(id);
			if (!sandbox) throw new Error(`Sandbox ${id} not found`);
			return sandbox;
		}
		static list(opts: { query?: { metadata?: Record<string, string> } }) {
			const wanted = Object.entries(opts.query?.metadata ?? {});
			const found = [...sandboxes.values()].filter((s) => wanted.every(([k, v]) => s.options.metadata[k] === v));
			return { nextItems: async () => found.map((s) => ({ sandboxId: s.sandboxId, metadata: s.options.metadata })) };
		}
		static async kill(id: string) {
			killed.push(id);
			return sandboxes.delete(id);
		}
	}
	class CommandExitError extends Error {}
	return { timeouts, terminals, killed, sandboxes, internet, Sandbox: FakeSandbox, CommandExitError, FileNotFoundError };
});
vi.mock("e2b", () => ({ Sandbox: e2b.Sandbox, CommandExitError: e2b.CommandExitError, FileNotFoundError: e2b.FileNotFoundError }));

const HOUR = 60 * 60 * 1000;
const ENVIRONMENT: SandboxEnvironment = { name: "default", image: "", template: "base", setup: undefined, env: {}, network: "on" };
const OFFLINE: SandboxEnvironment = { ...ENVIRONMENT, name: "offline", network: "off" };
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

let dataDir: string;
beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "open-ship-e2b-"));
	e2b.timeouts.length = 0;
	e2b.terminals.length = 0;
	e2b.killed.length = 0;
	e2b.sandboxes.clear();
	e2b.internet.always = false;
});
afterEach(async () => {
	vi.useRealTimers();
	await rm(dataDir, { recursive: true, force: true });
});

/** A new e2b backend, as the Instance has after a restart. */
const backend = () => createSandboxBackend(SETTINGS, dataDir);

function create(environment: SandboxEnvironment = ENVIRONMENT, id = "round-1") {
	return backend().create({ id, bundle: new Uint8Array(), branch: "fix", sha: "a".repeat(40), environment });
}

describe("e2b Sandbox lifetime", () => {
	it("extends the E2B timeout when a command runs later in the round", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const sandbox = await create();
		const before = e2b.timeouts.length;

		vi.setSystemTime(Date.now() + 50 * 60 * 1000);
		await sandbox.run(["git", "status"]);

		expect(e2b.timeouts.slice(before)).toEqual([HOUR]);
	});

	it("extends the E2B timeout when a new backend opens the Sandbox after a restart", async () => {
		await create();
		const before = e2b.timeouts.length;

		expect(await backend().open("round-1", ENVIRONMENT)).toBeDefined();

		expect(e2b.timeouts.slice(before)).toContain(HOUR);
	});

	it("extends the E2B timeout while a pi-env session is open, and stops when it closes", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const sandbox = await create();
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
		const sandbox = await create();
		const id = [...e2b.sandboxes.keys()][0]!;
		expect(sandbox.id).toBe("round-1");

		// After a restart: a backend that did not make the Sandbox.
		const restarted = backend();
		await restarted.destroy("round-1");
		expect(e2b.sandboxes.size).toBe(0);
		expect(e2b.killed).toEqual([id]);

		await restarted.destroy("round-1");
		expect(e2b.killed).toEqual([id]);
	});
});

describe("e2b Sandbox", () => {
	it("keeps the workspace at /workspace and tags the E2B Sandbox with the Sandbox id only", async () => {
		const sandbox = await create();

		expect(sandbox.target).toMatchObject({ kind: "daemon", id: "sandbox:e2b:round-1", cwd: "/workspace" });
		expect([...e2b.sandboxes.values()].map((s) => s.options.metadata)).toEqual([{ "open-ship.sandbox": "round-1" }]);
	});

	it("writes the name of the Sandbox environment in the ready marker", async () => {
		await create(OFFLINE);

		const [made] = e2b.sandboxes.values();
		expect(Buffer.from(made!.stored.get("/.open-ship-ready")!).toString()).toBe("offline\n");
	});

	it("opens a Sandbox that a round made before the upgrade, with an empty ready marker", async () => {
		const old = await e2b.Sandbox.create("base", { metadata: { "open-ship.sandbox": "round-old", "open-ship.environment": "default" }, allowInternetAccess: true });
		await old.files.write("/.open-ship-ready", new Uint8Array());

		expect((await backend().open("round-old", ENVIRONMENT))?.target.cwd).toBe("/workspace");
	});

	it("does not open an E2B Sandbox with no ready marker, and create replaces it", async () => {
		const half = await e2b.Sandbox.create("base", { metadata: { "open-ship.sandbox": "round-1" }, allowInternetAccess: true });

		expect(await backend().open("round-1", ENVIRONMENT)).toBeUndefined();
		await create();

		expect(e2b.killed).toContain(half.sandboxId);
		expect(e2b.sandboxes.size).toBe(1);
	});
});

describe("e2b network read-back", () => {
	it("starts the E2B Sandbox of a network: off environment with no internet access, and opens it after a restart", async () => {
		await create(OFFLINE);

		expect([...e2b.sandboxes.values()].map((s) => s.options.allowInternetAccess)).toEqual([false]);
		expect(await backend().open("round-1", OFFLINE)).toBeDefined();
	});

	it("kills an E2B Sandbox of a network: off environment that E2B reports with internet access at create", async () => {
		e2b.internet.always = true;

		await expect(create(OFFLINE)).rejects.toThrow("has network: off, but the e2b backend reports network on");
		expect(e2b.sandboxes.size).toBe(0);
	});

	it("kills an E2B Sandbox that E2B reports with internet access when it opens after a restart", async () => {
		await create(OFFLINE);
		e2b.internet.always = true;

		await expect(backend().open("round-1", OFFLINE)).rejects.toThrow("network: off");
		expect(e2b.sandboxes.size).toBe(0);
	});

	it("fails the check when E2B reports internet access for a network: off environment, and leaves no E2B Sandbox", async () => {
		e2b.internet.always = true;

		await expect(backend().check(OFFLINE)).rejects.toThrow("network: off");
		expect(e2b.sandboxes.size).toBe(0);
	});
});


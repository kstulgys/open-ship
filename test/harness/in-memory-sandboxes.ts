// An in-memory Sandbox platform for tests of the Sandbox lifecycle: the Sandboxes that exist and the network that each
// one reports live in memory. The files of each Sandbox are in a folder on the test host, and each command runs a real
// process there, so git and the code bundle work as in a real Sandbox. It is no sandbox: the processes run as the test
// user. A test can make any call of the driver fail, and can make the platform report the network on.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxEnvironment, SandboxNetwork } from "../../src/instance-config/instance-config.ts";
import { type SandboxDriver, type SandboxLayout, spawnCollect } from "../../src/sandbox/sandbox-parts.ts";

/** One call of the driver, as `failWhen` sees it. */
export type InMemoryCall =
	| { readonly op: "start" | "find" | "network" | "layout" | "destroy"; readonly id: string }
	| { readonly op: "exec"; readonly id: string; readonly argv: readonly string[] }
	| { readonly op: "readFile" | "writeFile"; readonly id: string; readonly path: string };

/** The error text of a call that `failWhen` makes fail. */
export const INJECTED_FAILURE = "injected failure";

export class InMemorySandboxes {
	/** Each Sandbox that exists, with the network that its environment asked for. */
	readonly #sandboxes = new Map<string, { network: SandboxNetwork }>();
	readonly #root: string;
	/** When set, the platform reports this network for every Sandbox, whatever its environment asked for. */
	reportedNetwork: SandboxNetwork | undefined;
	/** When it returns true for a call, that call fails: a command exits 1, and every other call throws. */
	failWhen: ((call: InMemoryCall) => boolean) | undefined;
	/** When set, the platform holds at most this many Sandboxes, and refuses to start another one. */
	sandboxLimit: number | undefined;

	private constructor(root: string) {
		this.#root = root;
	}

	static async create(): Promise<InMemorySandboxes> {
		return new InMemorySandboxes(await mkdtemp(join(tmpdir(), "open-ship-in-memory-")));
	}

	/** The ids of the Sandboxes that exist, sorted. */
	live(): string[] {
		return [...this.#sandboxes.keys()].sort();
	}

	/** A Sandbox that exists and has no ready marker, as a crash in the middle of `create` leaves it. */
	async addHalfMade(id: string): Promise<void> {
		this.#sandboxes.set(id, { network: "on" });
		await mkdir(this.#layout(id).home, { recursive: true });
	}

	async dispose(): Promise<void> {
		await rm(this.#root, { recursive: true, force: true });
	}

	#layout(id: string): SandboxLayout {
		const base = join(this.#root, id);
		return {
			home: join(base, "home"),
			workspace: join(base, "workspace"),
			daemon: join(base, "pi-env"),
			tmp: join(base, "tmp"),
			ready: join(base, "ready"),
		};
	}

	#fixed(id: string): Record<string, string> {
		const layout = this.#layout(id);
		return {
			PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			HOME: layout.home,
			TMPDIR: layout.tmp,
			LANG: "C.UTF-8",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
		};
	}

	/** Throws when `failWhen` picks the call; `false` for a command, which fails with exit code 1 instead. */
	#fails(call: InMemoryCall): boolean {
		if (!this.failWhen?.(call)) return false;
		if (call.op === "exec") return true;
		throw new Error(INJECTED_FAILURE);
	}

	#must(id: string): void {
		if (!this.#sandboxes.has(id)) throw new Error(`No Sandbox ${id}`);
	}

	/** A new driver on this platform, as an Instance has after a restart. */
	driver(): SandboxDriver {
		return {
			kind: "local",
			enforcesNetwork: true,
			start: async (id: string, environment: SandboxEnvironment) => {
				if (this.sandboxLimit !== undefined && !this.#sandboxes.has(id) && this.#sandboxes.size >= this.sandboxLimit) {
					throw new Error(`Sandbox limit reached: the platform holds ${this.sandboxLimit} Sandboxes`);
				}
				// The platform makes the Sandbox before the call can fail, as a real platform can.
				this.#sandboxes.set(id, { network: environment.network });
				await mkdir(this.#layout(id).home, { recursive: true });
				this.#fails({ op: "start", id });
			},
			find: async (id) => {
				this.#fails({ op: "find", id });
				return this.#sandboxes.has(id);
			},
			network: async (id) => {
				this.#fails({ op: "network", id });
				this.#must(id);
				return this.reportedNetwork ?? this.#sandboxes.get(id)!.network;
			},
			exec: async (id, argv, options) => {
				if (this.#fails({ op: "exec", id, argv })) return { exitCode: 1, stdout: "", stderr: INJECTED_FAILURE };
				this.#must(id);
				const [command, ...args] = argv as [string, ...string[]];
				const r = await spawnCollect(command, args, { cwd: options.cwd, env: { ...options.env, ...this.#fixed(id) }, input: options.input });
				return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
			},
			readFile: async (id, path) => {
				this.#fails({ op: "readFile", id, path });
				this.#must(id);
				return readFile(path).catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return undefined;
					throw error;
				});
			},
			writeFile: async (id, path, bytes) => {
				this.#fails({ op: "writeFile", id, path });
				this.#must(id);
				await writeFile(path, bytes);
			},
			destroy: async (id) => {
				this.#fails({ op: "destroy", id });
				this.#sandboxes.delete(id);
				await rm(join(this.#root, id), { recursive: true, force: true });
			},
			layout: async (id) => {
				this.#fails({ op: "layout", id });
				this.#must(id);
				return this.#layout(id);
			},
			target: (id, layout, environment) => ({
				kind: "daemon",
				id: `sandbox:in-memory:${id}`,
				cwd: layout.workspace,
				env: { ...environment.env, ...this.#fixed(id) },
				command: [layout.daemon],
			}),
		};
	}
}

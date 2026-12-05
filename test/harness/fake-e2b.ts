// A fake E2B for tests: the calls of the E2B SDK that the e2b Sandbox driver makes. Each E2B Sandbox is a folder on
// the test host, and the fixed paths of the driver (/workspace, /root, /tmp, the daemon and the ready marker) start in
// that folder, so the code bundle, the setup script and the pi-env daemon run as they would in E2B. A terminal is a
// shell with pipes in place of a terminal device. It is no sandbox: the processes run as the test user. The e2b
// backend tests on a mocked SDK are in test/e2b-sandboxes.test.ts, and the opt-in test against real E2B is in
// test/e2b-contract.test.ts.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type E2bPlatform, type E2bSdk, e2bDriver } from "../../src/sandbox/e2b.ts";
import type { SandboxDriver } from "../../src/sandbox/sandbox-parts.ts";

/** The metadata key that holds the Sandbox id that Open Ship gave an E2B Sandbox. */
const ID_KEY = "open-ship.sandbox";

interface CreateOptions {
	readonly apiKey?: string;
	readonly metadata?: Record<string, string>;
	readonly allowInternetAccess?: boolean;
}

interface FakeE2bSandbox {
	readonly sandboxId: string;
	readonly metadata: Record<string, string>;
	readonly allowInternetAccess: boolean | undefined;
	readonly root: string;
	readonly processes: Map<number, ChildProcess>;
}

class FakeCommandExitError extends Error {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	constructor(result: { exitCode: number; stdout: string; stderr: string }) {
		super(`exit status ${result.exitCode}`);
		this.exitCode = result.exitCode;
		this.stdout = result.stdout;
		this.stderr = result.stderr;
	}
}

class FakeFileNotFoundError extends Error {}

export class FakeE2b {
	readonly #base: string;
	readonly #sandboxes = new Map<string, FakeE2bSandbox>();
	#made = 0;
	/** The API key that the fake takes. A call with another key fails as E2B does. */
	readonly apiKey: string;
	/** When true, E2B reports internet access for every Sandbox, whatever the create call asked for. */
	reportInternet = false;
	/** When set, E2B runs at most this many Sandboxes at once, and refuses to create another one. */
	sandboxLimit: number | undefined;
	/** The Sandbox id of each E2B Sandbox that a create call made, in order. */
	readonly created: string[] = [];
	/** The E2B timeout that the driver set, in milliseconds, each time it set one. */
	readonly timeouts: number[] = [];

	private constructor(base: string, apiKey: string) {
		this.#base = base;
		this.apiKey = apiKey;
	}

	static async start(apiKey: string): Promise<FakeE2b> {
		return new FakeE2b(await mkdtemp(join(tmpdir(), "open-ship-fake-e2b-")), apiKey);
	}

	/** The platform of the e2b driver: the fake SDK, and a folder of the test host for each Sandbox id. */
	get platform(): E2bPlatform {
		return { sdk: async () => this.#sdk(), root: (id) => join(this.#base, id) };
	}

	/**
	 * A new e2b driver on this fake, as an Instance has after a restart, with the API key of the fake. Its bridge sockets
	 * go in a folder of the fake, which no Sandbox id can name.
	 */
	driver(): SandboxDriver {
		return e2bDriver({ apiKeyEnv: "E2B_API_KEY", apiKey: this.apiKey, domain: undefined }, join(this.#base, ".instance"), this.platform);
	}

	/** The Sandbox ids of the E2B Sandboxes that run now, sorted. */
	live(): string[] {
		return [...this.#sandboxes.values()].map((s) => s.metadata[ID_KEY] ?? "").sort();
	}

	/** Make an E2B Sandbox for Sandbox `id` with no ready marker, as a crash in the middle of `create` leaves it. */
	async addHalfMade(id: string): Promise<void> {
		await this.#create({ apiKey: this.apiKey, metadata: { [ID_KEY]: id }, allowInternetAccess: true });
	}

	async dispose(): Promise<void> {
		for (const id of [...this.#sandboxes.keys()]) await this.#kill(id);
		await rm(this.#base, { recursive: true, force: true });
	}

	#authorize(apiKey: string | undefined): void {
		if (apiKey !== this.apiKey) throw new Error("401: Invalid API key");
	}

	async #create(options: CreateOptions): Promise<FakeE2bSandbox> {
		this.#authorize(options.apiKey);
		if (this.sandboxLimit !== undefined && this.#sandboxes.size >= this.sandboxLimit) {
			throw new Error(`429: Rate limit exceeded: you reached the limit of ${this.sandboxLimit} concurrent E2B sandboxes`);
		}
		const metadata = { ...options.metadata };
		const root = join(this.#base, metadata[ID_KEY] ?? `no-id-${this.#made}`);
		for (const folder of ["root", "tmp", "usr/local/bin"]) await mkdir(join(root, folder), { recursive: true });
		this.#made += 1;
		const sandbox: FakeE2bSandbox = {
			sandboxId: `fake-e2b-${this.#made}`,
			metadata,
			allowInternetAccess: options.allowInternetAccess,
			root,
			processes: new Map(),
		};
		this.#sandboxes.set(sandbox.sandboxId, sandbox);
		this.created.push(metadata[ID_KEY] ?? "");
		return sandbox;
	}

	async #kill(sandboxId: string): Promise<boolean> {
		const sandbox = this.#sandboxes.get(sandboxId);
		if (!sandbox) return false;
		this.#sandboxes.delete(sandboxId);
		for (const child of sandbox.processes.values()) child.kill("SIGKILL");
		await rm(sandbox.root, { recursive: true, force: true });
		return true;
	}

	#connected(sandboxId: string, apiKey: string | undefined): FakeE2bSandbox {
		this.#authorize(apiKey);
		const sandbox = this.#sandboxes.get(sandboxId);
		if (!sandbox) throw new Error(`404: Sandbox ${sandboxId} not found`);
		return sandbox;
	}

	/** The connected handle of one E2B Sandbox, with the parts of the SDK handle that the driver calls. */
	#handle(sandbox: FakeE2bSandbox) {
		const fake = this;
		let pids = 0;
		return {
			sandboxId: sandbox.sandboxId,
			async setTimeout(ms: number) {
				fake.timeouts.push(ms);
			},
			async getInfo() {
				return {
					sandboxId: sandbox.sandboxId,
					metadata: sandbox.metadata,
					allowInternetAccess: fake.reportInternet ? true : sandbox.allowInternetAccess,
				};
			},
			async kill() {
				await fake.#kill(sandbox.sandboxId);
			},
			commands: {
				run: (command: string, options: { cwd?: string; envs?: Record<string, string> }) =>
					new Promise((resolve, reject) => {
						const child = spawn("/bin/sh", ["-c", command], { cwd: options.cwd, env: options.envs ?? {} });
						const stdout: Buffer[] = [];
						const stderr: Buffer[] = [];
						child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
						child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
						child.on("error", reject);
						child.on("close", (code) => {
							const result = { exitCode: code ?? 1, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
							// The SDK throws for a command that exits with a code other than 0.
							if (result.exitCode === 0) resolve(result);
							else reject(new FakeCommandExitError(result));
						});
					}),
			},
			files: {
				async read(path: string) {
					try {
						return new Uint8Array(await readFile(path));
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new FakeFileNotFoundError(`${path} not found`);
						throw error;
					}
				},
				async write(path: string, bytes: Uint8Array) {
					await mkdir(dirname(path), { recursive: true });
					await writeFile(path, bytes);
				},
			},
			pty: {
				async create(options: { cwd?: string; onData: (data: Uint8Array) => void }) {
					const child = spawn("/bin/sh", [], {
						cwd: options.cwd,
						env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: join(sandbox.root, "root") },
					});
					pids += 1;
					const pid = pids;
					sandbox.processes.set(pid, child);
					// A terminal sends both streams to one output.
					child.stdout.on("data", (chunk: Buffer) => options.onData(new Uint8Array(chunk)));
					child.stderr.on("data", (chunk: Buffer) => options.onData(new Uint8Array(chunk)));
					const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
					exited.then(() => sandbox.processes.delete(pid));
					return { pid, wait: () => exited };
				},
				async sendInput(pid: number, bytes: Uint8Array) {
					const child = sandbox.processes.get(pid);
					if (!child) throw new Error(`No terminal ${pid}`);
					child.stdin?.write(bytes);
				},
				async kill(pid: number) {
					sandbox.processes.get(pid)?.kill("SIGKILL");
					return true;
				},
			},
		};
	}

	/** The parts of the E2B SDK module that the driver uses. */
	#sdk(): E2bSdk {
		const fake = this;
		class Sandbox {
			static async create(_template: string, options: CreateOptions) {
				return fake.#handle(await fake.#create(options));
			}
			static async connect(sandboxId: string, options: { apiKey?: string }) {
				return fake.#handle(fake.#connected(sandboxId, options.apiKey));
			}
			static list(options: { apiKey?: string; query?: { metadata?: Record<string, string> } }) {
				return {
					nextItems: async () => {
						fake.#authorize(options.apiKey);
						const wanted = Object.entries(options.query?.metadata ?? {});
						return [...fake.#sandboxes.values()]
							.filter((s) => wanted.every(([key, value]) => s.metadata[key] === value))
							.map((s) => ({ sandboxId: s.sandboxId, metadata: s.metadata, state: "running" }));
					},
				};
			}
			static async kill(sandboxId: string, options: { apiKey?: string }) {
				fake.#authorize(options.apiKey);
				return fake.#kill(sandboxId);
			}
		}
		return { Sandbox, CommandExitError: FakeCommandExitError, FileNotFoundError: FakeFileNotFoundError } as unknown as E2bSdk;
	}
}

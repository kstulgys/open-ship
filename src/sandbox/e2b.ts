// The e2b Sandbox backend: one E2B Sandbox for each Steward round, made from the E2B template of its Sandbox
// environment (ADR 0006). The code goes in and the commits come out as git bundles, as on the docker backend, so the
// Instance still pushes with the app token. Only the Instance's own E2B calls use the E2B API key: no Sandbox command
// gets it.
//
// The coding tools reach the Sandbox through a pi-env daemon in it. The pi-env client starts a small local program that
// connects its stdin and stdout to a Unix socket of this backend, and the backend joins that socket to a terminal in
// the E2B Sandbox where the daemon runs. The terminal is in raw mode, so the bytes of the pi-env protocol pass unchanged.
import { randomBytes, createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { packagedDaemon } from "@earendil-works/pi-env";
import type { ConnectionOpts, Sandbox as E2bSandbox } from "e2b";
import type { SandboxEnvironment, SandboxSettings } from "../instance-config/instance-config.ts";
import {
	checkId,
	checkout,
	environmentOf,
	mustEnvironment,
	type RunResult,
	type Sandbox,
	type SandboxBackend,
	sandboxOf,
	shellQuote,
} from "./sandbox.ts";

/** The fixed variables of each command. The variables of the Sandbox environment come first, so these win. */
const E2B_ENV = {
	PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	HOME: "/root",
	LANG: "C.UTF-8",
	GIT_TERMINAL_PROMPT: "0",
};
const USER = "root";
const WORKSPACE = "/workspace";
const DAEMON_PATH = "/usr/local/bin/pi-env";
/** A file that `create` writes last, so a half-made Sandbox is never taken for a ready one. */
const READY_FILE = "/.open-ship-ready";
/** The metadata keys of an E2B Sandbox: the Sandbox id that Open Ship gave it, and the name of its Sandbox environment. */
const ID_KEY = "open-ship.sandbox";
const ENVIRONMENT_KEY = "open-ship.environment";
/**
 * The E2B timeout of a Sandbox: E2B removes it this long after it starts or after the last time Open Ship extends it.
 * Open Ship extends it while a round uses the Sandbox: when `open` finds it, before a command, and while a pi-env
 * session is open. One hour is the longest timeout on the E2B Hobby plan. The E2B SDK says that a Sandbox lives at most
 * one hour on Hobby and at most 24 hours on Pro, whatever the extensions. A Sandbox that E2B removed is made again by
 * the next round.
 */
const LIFETIME_MS = 60 * 60 * 1000;
/** How often Open Ship extends the E2B timeout of a Sandbox that a round uses, at most. */
const KEEP_ALIVE_MS = 10 * 60 * 1000;
/** The largest input that one request sends to the terminal of a pi-env daemon. */
const INPUT_CHUNK = 1024 * 1024;

/**
 * The local program that the pi-env client starts: it sends its arguments (`serve --token <hex>`) as the first line,
 * then joins its stdin and stdout to the Unix socket in its first argument.
 */
const BRIDGE_CLIENT = [
	'const s = require("node:net").connect(process.argv[1]);',
	's.write(process.argv.slice(2).join(" ") + "\\n");',
	"process.stdin.pipe(s);",
	"s.pipe(process.stdout);",
	's.on("close", () => process.exit(0));',
	's.on("error", () => process.exit(1));',
].join(" ");

export function e2bBackend(settings: SandboxSettings, dataDir: string): SandboxBackend {
	const e2b = settings.e2b;
	if (!e2b) throw new Error("The e2b backend needs sandbox.e2b settings");
	const connection: ConnectionOpts = { apiKey: e2b.apiKey, ...(e2b.domain !== undefined && { domain: e2b.domain }) };
	const sdk = () => import("e2b");
	const bridgeFolder = join(dataDir, "e2b");
	const bridges = new Map<string, Server>();
	/** The E2B Sandbox of each Sandbox id that this process made, so `open` does not wait for the E2B list to show it. */
	const made = new Map<string, string>();
	/** When Open Ship last extended the E2B timeout of each E2B Sandbox, by its E2B id. */
	const extended = new Map<string, number>();

	/**
	 * Set the E2B timeout of a Sandbox to `LIFETIME_MS` from now, at most once each `KEEP_ALIVE_MS`. A refusal (as at the
	 * end of the longest life that the E2B plan allows) does not stop the command: the Sandbox lives on until E2B removes it.
	 */
	async function keepAlive(sandbox: E2bSandbox, force = false): Promise<void> {
		const now = Date.now();
		const last = extended.get(sandbox.sandboxId);
		if (!force && last !== undefined && now - last < KEEP_ALIVE_MS) return;
		extended.set(sandbox.sandboxId, now);
		await sandbox.setTimeout(LIFETIME_MS).catch(() => undefined);
	}

	async function start(id: string, environment: SandboxEnvironment): Promise<E2bSandbox> {
		const { Sandbox } = await sdk();
		return Sandbox.create(environment.template, {
			...connection,
			timeoutMs: LIFETIME_MS,
			allowInternetAccess: environment.network === "on",
			metadata: { [ID_KEY]: id, [ENVIRONMENT_KEY]: environment.name },
		});
	}

	/** The running E2B Sandboxes that carry this Sandbox id. */
	async function find(id: string) {
		const { Sandbox } = await sdk();
		return Sandbox.list({ ...connection, query: { metadata: { [ID_KEY]: id }, state: ["running"] } }).nextItems();
	}

	async function exec(sandbox: E2bSandbox, argv: readonly string[], environment: SandboxEnvironment, cwd = WORKSPACE): Promise<RunResult> {
		const { CommandExitError } = await sdk();
		await keepAlive(sandbox);
		try {
			const r = await sandbox.commands.run(argv.map(shellQuote).join(" "), {
				cwd,
				user: USER,
				envs: { ...environment.env, ...E2B_ENV },
				shell: ["/bin/sh", "-c"],
				timeoutMs: 0,
			});
			return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
		} catch (error) {
			if (error instanceof CommandExitError) return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
			throw error;
		}
	}

	async function must(sandbox: E2bSandbox, argv: readonly string[], environment: SandboxEnvironment, cwd = WORKSPACE): Promise<string> {
		const r = await exec(sandbox, argv, environment, cwd);
		if (r.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in the Sandbox: ${(r.stderr || r.stdout).trim()}`);
		return r.stdout.trim();
	}

	/** A short socket path for each Sandbox id: a Unix socket path has a small length limit. */
	const socketPath = (id: string) => join(bridgeFolder, `${createHash("sha256").update(id).digest("hex").slice(0, 16)}.sock`);

	/** Start the Unix socket that joins pi-env clients to daemons in the E2B Sandbox `sandboxId`, once for each id. */
	async function ensureBridge(id: string, sandboxId: string): Promise<string> {
		const path = socketPath(id);
		if (bridges.has(id)) return path;
		await mkdir(bridgeFolder, { recursive: true, mode: 0o700 });
		await rm(path, { force: true });
		const server = createServer((socket) => {
			serveDaemon(socket, sandboxId).catch(() => socket.destroy());
		});
		bridges.set(id, server);
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, () => resolve());
		});
		// An open socket must not keep the Instance process alive.
		server.unref();
		return path;
	}

	function closeBridge(id: string): void {
		bridges.get(id)?.close();
		bridges.delete(id);
	}

	/**
	 * One pi-env client on `socket`: start the daemon in a terminal of the E2B Sandbox, then pass bytes both ways. The
	 * client's bytes wait until the daemon prints its sync line, because the terminal is not in raw mode before that.
	 */
	async function serveDaemon(socket: Socket, sandboxId: string): Promise<void> {
		socket.pause();
		const first = await firstLine(socket);
		if (!first || !/^serve --token [0-9a-f]+$/.test(first.line)) throw new Error("Bad pi-env bridge request");
		const token = first.line.split(" ")[2]!;
		const { Sandbox } = await sdk();
		const sandbox = await Sandbox.connect(sandboxId, connection);
		const queue: Buffer[] = first.rest.length > 0 ? [first.rest] : [];
		let ready = false;
		let sending = false;
		let seen = "";
		let pid: number | undefined;
		const pump = () => {
			if (!ready || sending || queue.length === 0 || pid === undefined) return;
			const all = Buffer.concat(queue);
			const chunk = all.subarray(0, INPUT_CHUNK);
			queue.length = 0;
			if (all.length > chunk.length) queue.push(all.subarray(chunk.length));
			sending = true;
			sandbox.pty.sendInput(pid, chunk).then(
				() => {
					sending = false;
					pump();
				},
				() => socket.destroy(),
			);
		};
		// A command in a pi-env session can take longer than the E2B timeout; the session keeps the Sandbox alive.
		const alive = setInterval(() => void keepAlive(sandbox, true), KEEP_ALIVE_MS);
		alive.unref();
		socket.on("close", () => clearInterval(alive));
		const terminal = await sandbox.pty.create({
			cols: 200,
			rows: 50,
			user: USER,
			cwd: WORKSPACE,
			timeoutMs: 0,
			onData: (data) => {
				socket.write(data);
				if (ready) return;
				seen = (seen + Buffer.from(data).toString("latin1")).slice(-512);
				if (seen.includes(`PI-ENV ${token}`)) {
					ready = true;
					pump();
				}
			},
		});
		pid = terminal.pid;
		socket.on("data", (data: Buffer) => {
			queue.push(data);
			pump();
		});
		socket.on("close", () => {
			sandbox.pty.kill(terminal.pid).catch(() => undefined);
		});
		socket.resume();
		await sandbox.pty.sendInput(terminal.pid, Buffer.from(`stty raw -echo -iexten; exec ${DAEMON_PATH} ${first.line}\n`));
		terminal.wait().then(
			() => socket.end(),
			() => socket.end(),
		);
	}

	function make(id: string, sandbox: E2bSandbox, environment: SandboxEnvironment, bridge: string): Sandbox {
		return sandboxOf({
			id,
			target: {
				kind: "daemon",
				id: `sandbox:e2b:${id}`,
				cwd: WORKSPACE,
				env: { ...environment.env, ...E2B_ENV },
				// `env -i`: the local program gets none of the Instance environment.
				command: ["env", "-i", process.execPath, "-e", BRIDGE_CLIENT, bridge],
			},
			environment,
			run: (argv) => exec(sandbox, argv, environment),
			readBytes: (path) => sandbox.files.read(path, { format: "bytes", user: USER }),
			async writeBytes(path, bytes) {
				await sandbox.files.write(path, bytes, { user: USER });
			},
			tmp: "/tmp",
			async dispose() {
				closeBridge(id);
				made.delete(id);
				extended.delete(sandbox.sandboxId);
				await sandbox.kill();
			},
		});
	}

	/** The running E2B Sandbox of this Sandbox id, connected. */
	async function connectTo(id: string): Promise<E2bSandbox | undefined> {
		const { Sandbox } = await sdk();
		const known = made.get(id);
		if (known) {
			const sandbox = await Sandbox.connect(known, connection).catch(() => undefined);
			if (sandbox) return sandbox;
			made.delete(id);
		}
		const [info] = await find(id);
		return info && Sandbox.connect(info.sandboxId, connection);
	}

	async function open(id: string): Promise<Sandbox | undefined> {
		checkId(id);
		const sandbox = await connectTo(id);
		if (!sandbox) return undefined;
		const environment = environmentOf(settings, (await sandbox.getInfo()).metadata[ENVIRONMENT_KEY]);
		if (!environment) return undefined;
		if ((await exec(sandbox, ["test", "-e", READY_FILE], environment, "/")).exitCode !== 0) return undefined;
		await keepAlive(sandbox, true);
		return make(id, sandbox, environment, await ensureBridge(id, sandbox.sandboxId));
	}

	return {
		kind: "e2b",
		open,
		async check(environment) {
			const sandbox = await start(`check-${randomBytes(6).toString("hex")}`, environment);
			try {
				return await must(sandbox, ["git", "--version"], environment, "/");
			} finally {
				await sandbox.kill().catch(() => undefined);
			}
		},
		async create(spec) {
			const opened = await open(spec.id);
			if (opened) return opened;
			const environment = mustEnvironment(settings, spec.environment);
			// A Sandbox that a crash left half-made is removed first.
			const { Sandbox } = await sdk();
			for (const old of await find(spec.id)) await Sandbox.kill(old.sandboxId, connection);
			closeBridge(spec.id);
			made.delete(spec.id);
			const sandbox = await start(spec.id, environment);
			try {
				await must(sandbox, ["mkdir", "-p", WORKSPACE], environment, "/");
				const machine = await must(sandbox, ["uname", "-m"], environment, "/");
				const arch = machine === "aarch64" || machine === "arm64" ? "arm64" : "x64";
				await sandbox.files.write(DAEMON_PATH, await readFile(packagedDaemon({ platform: "linux", arch })), { user: USER });
				await must(sandbox, ["chmod", "755", DAEMON_PATH], environment, "/");
				await sandbox.files.write("/tmp/open-ship-import.bundle", spec.bundle, { user: USER });
				await checkout((argv) => exec(sandbox, argv, environment), "/tmp/open-ship-import.bundle", spec);
				await must(sandbox, ["sh", "-c", `rm -f /tmp/open-ship-import.bundle && touch ${READY_FILE}`], environment, "/");
			} catch (error) {
				await sandbox.kill().catch(() => undefined);
				throw error;
			}
			made.set(spec.id, sandbox.sandboxId);
			return make(spec.id, sandbox, environment, await ensureBridge(spec.id, sandbox.sandboxId));
		},
	};
}

/** The first line of `socket`, and the bytes after it. `undefined` when the socket closes first. */
function firstLine(socket: Socket): Promise<{ line: string; rest: Buffer } | undefined> {
	return new Promise((resolve) => {
		let buffer = Buffer.alloc(0);
		const onData = (data: Buffer) => {
			buffer = Buffer.concat([buffer, data]);
			const end = buffer.indexOf(10);
			if (end === -1) {
				if (buffer.length > 4096) done(undefined);
				return;
			}
			done({ line: buffer.subarray(0, end).toString("utf8"), rest: buffer.subarray(end + 1) });
		};
		const done = (value: { line: string; rest: Buffer } | undefined) => {
			socket.off("data", onData);
			socket.off("close", onClose);
			socket.pause();
			resolve(value);
		};
		const onClose = () => done(undefined);
		socket.on("data", onData);
		socket.on("close", onClose);
		socket.resume();
	});
}

// The e2b Sandbox backend: one E2B Sandbox for each Steward round, made from the E2B template of its Sandbox
// environment (ADR 0006). The code goes in and the commits come out as git bundles, as on the docker backend, so the
// Instance still pushes with the app token. Only the Instance's own E2B calls use the E2B API key: no Sandbox command
// gets it.
//
// The coding tools reach the Sandbox through a pi-env daemon in it. The pi-env client starts a small local program that
// connects its stdin and stdout to a Unix socket of this backend (see daemon-bridge.ts), and the backend joins that
// socket to a terminal in the E2B Sandbox where the daemon runs. The terminal is in raw mode, so the bytes of the pi-env protocol pass unchanged.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { packagedDaemon } from "@earendil-works/pi-env";
import type { ConnectionOpts, Sandbox as E2bSandbox } from "e2b";
import type { SandboxEnvironment, SandboxSettings } from "../instance-config/instance-config.ts";
import { bridgeCommand, bridgeSockets, daemonRequest } from "./daemon-bridge.ts";
import { environmentOf } from "./environment.ts";
import {
	checkId,
	checkout,
	DAEMON_PATH,
	daemonArch,
	INPUT_CHUNK,
	READY_FILE,
	type RunResult,
	type Sandbox,
	type SandboxBackend,
	sandboxOf,
	shellQuote,
	WORKSPACE,
} from "./sandbox-parts.ts";

/** The fixed variables of each command. The variables of the Sandbox environment come first, so these win. */
const E2B_ENV = {
	PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	HOME: "/root",
	LANG: "C.UTF-8",
	GIT_TERMINAL_PROMPT: "0",
};
const USER = "root";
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

export function e2bBackend(settings: SandboxSettings, dataDir: string): SandboxBackend {
	const e2b = settings.e2b;
	if (!e2b) throw new Error("The e2b backend needs sandbox.e2b settings");
	const connection: ConnectionOpts = { apiKey: e2b.apiKey, ...(e2b.domain !== undefined && { domain: e2b.domain }) };
	const sdk = () => import("e2b");
	const bridges = bridgeSockets(join(dataDir, "e2b"));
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

	/**
	 * One pi-env client on `socket`: start the daemon in a terminal of the E2B Sandbox, then pass bytes both ways. The
	 * client's bytes wait until the daemon prints its sync line, because the terminal is not in raw mode before that.
	 */
	async function serveDaemon(socket: Socket, sandboxId: string): Promise<void> {
		const first = await daemonRequest(socket);
		const { token } = first;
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
				command: bridgeCommand(bridge),
			},
			environment,
			run: (argv) => exec(sandbox, argv, environment),
			readBytes: (path) => sandbox.files.read(path, { format: "bytes", user: USER }),
			async writeBytes(path, bytes) {
				await sandbox.files.write(path, bytes, { user: USER });
			},
			tmp: "/tmp",
			async dispose() {
				bridges.close(id);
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

	async function open(id: string, given?: SandboxEnvironment): Promise<Sandbox | undefined> {
		checkId(id);
		const sandbox = await connectTo(id);
		if (!sandbox) return undefined;
		const environment = given ?? environmentOf(settings, (await sandbox.getInfo()).metadata[ENVIRONMENT_KEY]);
		if (!environment) return undefined;
		if ((await exec(sandbox, ["test", "-e", READY_FILE], environment, "/")).exitCode !== 0) return undefined;
		await keepAlive(sandbox, true);
		return make(id, sandbox, environment, await bridges.ensure(id, (socket) => serveDaemon(socket, sandbox.sandboxId)));
	}

	return {
		kind: "e2b",
		open,
		async destroy(id) {
			checkId(id);
			const { Sandbox } = await sdk();
			bridges.close(id);
			const known = made.get(id);
			made.delete(id);
			const sandboxIds = new Set((await find(id)).map((info) => info.sandboxId));
			if (known !== undefined) sandboxIds.add(known);
			for (const sandboxId of sandboxIds) {
				extended.delete(sandboxId);
				await Sandbox.kill(sandboxId, connection);
			}
		},
		async check(environment) {
			const sandbox = await start(`check-${randomBytes(6).toString("hex")}`, environment);
			try {
				return await must(sandbox, ["git", "--version"], environment, "/");
			} finally {
				await sandbox.kill().catch(() => undefined);
			}
		},
		async create(spec) {
			const opened = await open(spec.id, spec.environment);
			if (opened) return opened;
			const environment = spec.environment;
			// A Sandbox that a crash left half-made is removed first.
			const { Sandbox } = await sdk();
			for (const old of await find(spec.id)) await Sandbox.kill(old.sandboxId, connection);
			bridges.close(spec.id);
			made.delete(spec.id);
			const sandbox = await start(spec.id, environment);
			try {
				await must(sandbox, ["mkdir", "-p", WORKSPACE], environment, "/");
				const arch = daemonArch(await must(sandbox, ["uname", "-m"], environment, "/"));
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
			return make(spec.id, sandbox, environment, await bridges.ensure(spec.id, (socket) => serveDaemon(socket, sandbox.sandboxId)));
		},
	};
}

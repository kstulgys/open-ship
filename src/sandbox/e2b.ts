// The e2b Sandbox driver: one E2B Sandbox for each Steward round, made from the E2B template of its Sandbox environment
// (ADR 0006). The Sandbox lifecycle (lifecycle.ts) runs the steps of create, open, destroy and check over it. The code
// goes in and the commits come out as git bundles, as on the docker backend, so the Instance still pushes with the app
// token. Only the Instance's own E2B calls use the E2B API key: no Sandbox command gets it.
//
// The coding tools reach the Sandbox through a pi-env daemon in it. The pi-env client starts a small local program that
// connects its stdin and stdout to a Unix socket of this driver (see daemon-bridge.ts), and the driver joins that
// socket to a terminal in the E2B Sandbox where the daemon runs. The terminal is in raw mode, so the bytes of the pi-env protocol pass unchanged.
import type { Socket } from "node:net";
import { join } from "node:path";
import type * as E2bModule from "e2b";
import type { ConnectionOpts, Sandbox as E2bSandbox } from "e2b";
import type { SandboxBackendSettingsByName } from "../instance-config/instance-config.ts";
import type { Raw, Validator } from "../instance-config/validator.ts";
import { bridgeCommand, bridgeSockets, daemonRequest } from "./daemon-bridge.ts";
import {
	blockSecretName,
	DAEMON_PATH,
	INPUT_CHUNK,
	READY_FILE,
	type SandboxBackendDefinition,
	type SandboxDriver,
	type SandboxLayout,
	shellQuote,
	WORKSPACE,
} from "./sandbox-parts.ts";

/** The E2B template of a Sandbox environment that names none: E2B's own base template, which has git. */
export const DEFAULT_E2B_TEMPLATE = "base";

/** The variable that holds the E2B API key when `sandbox.e2b.api_key_env` names none. */
const DEFAULT_API_KEY_ENV = "E2B_API_KEY";

/**
 * The E2B account of the `e2b` backend (ADR 0006). Only the Instance's own E2B calls use the key: it never enters a
 * Sandbox.
 */
export interface E2bSettings {
	/** The environment variable that holds the E2B API key. */
	readonly apiKeyEnv: string;
	readonly apiKey: string;
	/** The domain of a self-hosted E2B; `undefined` for E2B's own service. */
	readonly domain: string | undefined;
}

export const e2bDefinition: SandboxBackendDefinition<"e2b"> = {
	name: "e2b",
	read: readE2b,
	ownedKeys: ["e2b"],
	acceptedKeys: [],
	refusal: () => undefined,
	// The E2B API key can start more Sandboxes, so it stays out of each Sandbox on each backend (ADR 0006).
	secretNames: (sandbox) => blockSecretName(sandbox, "e2b", "api_key_env", DEFAULT_API_KEY_ENV, "the E2B API key"),
	startsFrom: {
		key: "template",
		default: DEFAULT_E2B_TEMPLATE,
		refusal: "on the e2b backend a Sandbox environment names a template",
		shows: (from) => `template ${from}`,
	},
	sizedBy: "the E2B template sets it",
	readsSize: undefined,
	where: (settings) => settings.e2b.domain,
	warnings: () => [],
	driver: (settings, dataDir) => e2bDriver(settings.e2b, dataDir),
};

/** `sandbox.e2b`: the E2B API key and an optional domain. The key must be set on the e2b backend. */
function readE2b(v: Validator, sandbox: Raw): SandboxBackendSettingsByName["e2b"] | undefined {
	const e2b = v.object("sandbox.e2b", sandbox.e2b ?? {}, ["api_key_env", "domain"]) ?? {};
	const key = v.secret("sandbox.e2b.api_key_env", e2b.api_key_env ?? DEFAULT_API_KEY_ENV);
	const domain = v.optionalString("sandbox.e2b.domain", e2b.domain);
	return key && { backend: "e2b", e2b: { apiKeyEnv: key.env, apiKey: key.value, domain } };
}

/**
 * The fixed variables of each command, except the home folder. The variables of the Sandbox environment come first, so
 * these win.
 */
const E2B_ENV = {
	PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	LANG: "C.UTF-8",
	GIT_TERMINAL_PROMPT: "0",
};
const USER = "root";
/** The fixed paths of every E2B Sandbox, under `root`: `""` in E2B. */
function layoutUnder(root: string): SandboxLayout {
	return {
		home: `${root}/root`,
		workspace: `${root}${WORKSPACE}`,
		daemon: `${root}${DAEMON_PATH}`,
		tmp: `${root}/tmp`,
		ready: `${root}${READY_FILE}`,
	};
}

/** The parts of the E2B SDK that the driver calls. */
export type E2bSdk = Pick<typeof E2bModule, "Sandbox" | "CommandExitError" | "FileNotFoundError">;

/**
 * Where the e2b driver finds E2B: the SDK, and the folder where the fixed paths of a Sandbox start. In E2B the paths
 * start at `/`. The fake E2B of the tests gives each Sandbox a folder on the test host.
 */
export interface E2bPlatform {
	readonly sdk: () => Promise<E2bSdk>;
	readonly root: (id: string) => string;
}

/** E2B itself. */
const E2B_PLATFORM: E2bPlatform = { sdk: () => import("e2b"), root: () => "" };

/** The metadata key of an E2B Sandbox that holds the Sandbox id that Open Ship gave it. `find` looks for it. */
const ID_KEY = "open-ship.sandbox";
/**
 * The E2B timeout of a Sandbox: E2B removes it this long after it starts or after the last time Open Ship extends it.
 * Open Ship extends it while a round uses the Sandbox: when `open` finds it, before a command, and while a pi-env
 * session is open. One hour is the longest timeout on the E2B Hobby plan. The E2B SDK says that a Sandbox lives at most
 * one hour on Hobby and at most 24 hours on Pro, whatever the extensions. When E2B removes the Sandbox during a round,
 * the round fails with an error and the Steward session ends.
 */
const LIFETIME_MS = 60 * 60 * 1000;
/** How often Open Ship extends the E2B timeout of a Sandbox that a round uses, at most. */
const KEEP_ALIVE_MS = 10 * 60 * 1000;

export function e2bDriver(e2b: E2bSettings, dataDir: string, platform: E2bPlatform = E2B_PLATFORM): SandboxDriver {
	const connection: ConnectionOpts = { apiKey: e2b.apiKey, ...(e2b.domain !== undefined && { domain: e2b.domain }) };
	const { sdk } = platform;
	const layoutOf = (id: string) => layoutUnder(platform.root(id));
	/** The fixed variables of each command in Sandbox `id`. */
	const fixed = (id: string) => ({ ...E2B_ENV, HOME: layoutOf(id).home });
	const bridges = bridgeSockets(join(dataDir, "e2b"));
	/**
	 * The connected E2B Sandbox of each Sandbox id that this process started or found, so a later call does not wait for
	 * the E2B list to show it.
	 */
	const connected = new Map<string, E2bSandbox>();
	/** The bridge socket of each connected Sandbox id. */
	const sockets = new Map<string, string>();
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

	/** The running E2B Sandboxes that carry this Sandbox id. */
	async function list(id: string) {
		const { Sandbox } = await sdk();
		return Sandbox.list({ ...connection, query: { metadata: { [ID_KEY]: id }, state: ["running"] } }).nextItems();
	}

	/** Keep `sandbox` as the E2B Sandbox of `id`, and start the bridge socket of the coding tools. */
	async function keep(id: string, sandbox: E2bSandbox): Promise<void> {
		connected.set(id, sandbox);
		sockets.set(id, await bridges.ensure(id, (socket) => serveDaemon(socket, sandbox.sandboxId, layoutOf(id))));
	}

	/** The connected E2B Sandbox of `id`; it throws when there is none. */
	function sandboxOf(id: string): E2bSandbox {
		const sandbox = connected.get(id);
		if (!sandbox) throw new Error(`The E2B Sandbox of Sandbox ${id} is not connected`);
		return sandbox;
	}

	/**
	 * One pi-env client on `socket`: start the daemon in a terminal of the E2B Sandbox, then pass bytes both ways. The
	 * client's bytes wait until the daemon prints its sync line, because the terminal is not in raw mode before that.
	 */
	async function serveDaemon(socket: Socket, sandboxId: string, layout: SandboxLayout): Promise<void> {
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
			cwd: layout.workspace,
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
		await sandbox.pty.sendInput(terminal.pid, Buffer.from(`stty raw -echo -iexten; exec ${layout.daemon} ${first.line}\n`));
		terminal.wait().then(
			() => socket.end(),
			() => socket.end(),
		);
	}

	return {
		kind: "e2b",
		enforcesNetwork: true,
		async start(id, environment) {
			const { Sandbox } = await sdk();
			const sandbox = await Sandbox.create(environment.from ?? DEFAULT_E2B_TEMPLATE, {
				...connection,
				timeoutMs: LIFETIME_MS,
				allowInternetAccess: environment.network === "on",
				metadata: { [ID_KEY]: id },
			});
			extended.set(sandbox.sandboxId, Date.now());
			await keep(id, sandbox);
		},
		async find(id) {
			const { Sandbox } = await sdk();
			const known = connected.get(id);
			let sandbox = known && (await Sandbox.connect(known.sandboxId, connection).catch(() => undefined));
			if (!sandbox) {
				connected.delete(id);
				const [info] = await list(id);
				if (!info) return false;
				sandbox = await Sandbox.connect(info.sandboxId, connection);
			}
			// The round that finds the Sandbox uses it next.
			await keepAlive(sandbox, true);
			await keep(id, sandbox);
			return true;
		},
		async network(id) {
			// E2B leaves the value out when the create call did not set it; internet access is on by default.
			const info = await sandboxOf(id).getInfo();
			return info.allowInternetAccess === false ? "off" : "on";
		},
		async exec(id, argv, options) {
			if (options.input !== undefined) throw new Error("The e2b backend cannot send standard input to a command");
			const { CommandExitError } = await sdk();
			const sandbox = sandboxOf(id);
			await keepAlive(sandbox);
			try {
				const r = await sandbox.commands.run(argv.map(shellQuote).join(" "), {
					cwd: options.cwd,
					user: USER,
					envs: { ...options.env, ...fixed(id) },
					shell: ["/bin/sh", "-c"],
					timeoutMs: 0,
				});
				return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
			} catch (error) {
				if (error instanceof CommandExitError) return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
				throw error;
			}
		},
		async readFile(id, path) {
			const { FileNotFoundError } = await sdk();
			try {
				return await sandboxOf(id).files.read(path, { format: "bytes", user: USER });
			} catch (error) {
				if (error instanceof FileNotFoundError) return undefined;
				throw error;
			}
		},
		async writeFile(id, path, bytes) {
			await sandboxOf(id).files.write(path, bytes, { user: USER });
		},
		async destroy(id) {
			const { Sandbox } = await sdk();
			bridges.close(id);
			sockets.delete(id);
			const known = connected.get(id);
			connected.delete(id);
			const sandboxIds = new Set((await list(id)).map((info) => info.sandboxId));
			if (known !== undefined) sandboxIds.add(known.sandboxId);
			for (const sandboxId of sandboxIds) {
				extended.delete(sandboxId);
				await Sandbox.kill(sandboxId, connection);
			}
		},
		layout: async (id) => layoutOf(id),
		target(id, layout, environment) {
			const socket = sockets.get(id);
			if (socket === undefined) throw new Error(`The E2B Sandbox of Sandbox ${id} is not connected`);
			return {
				kind: "daemon",
				id: `sandbox:e2b:${id}`,
				cwd: layout.workspace,
				env: { ...environment.env, ...fixed(id) },
				command: bridgeCommand(socket),
			};
		},
	};
}


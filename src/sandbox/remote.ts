// The remote Sandbox driver: one Sandbox on a Sandbox service for each Steward round. The Instance talks to the service
// with the small HTTP protocol of docs/steward/remote-sandbox-protocol.md: create a Sandbox with its Sandbox
// environment, read its record, run a command over a WebSocket with streamed output and an exit code, put and get a
// file (the git bundles and the pi-env daemon), and destroy the Sandbox. The Sandbox lifecycle (lifecycle.ts) calls
// them in the order of that doc. The code goes in and the commits come out as git bundles, as on the other backends, so
// the Instance still pushes with the app token (ADR 0003).
//
// Only the Instance's own calls to the service carry the bearer token, in the Authorization header. No command and no
// body gets it, and the Instance config refuses a Sandbox environment that names its variable (ADR 0005).
//
// The Sandbox id is the id on the service, so the Sandbox of a round is found again after a restart. The service gives
// each command the variables of the create request, so a command sends none. The coding tools reach a pi-env daemon in
// the Sandbox: the driver joins the Unix socket of the pi-env client (see daemon-bridge.ts) to the stdin and stdout of an
// exec WebSocket that runs the daemon.
//
// For `network: off`, the service must enforce it. The driver reports the network of the service's record of the
// Sandbox, and the lifecycle destroys a Sandbox whose record does not say `off`.
import type { Socket } from "node:net";
import { join } from "node:path";
import type { Clock } from "../durable/durable.ts";
import type { SandboxBackendSettingsByName, SandboxEnvironment, SandboxNetwork, ServiceSettings } from "../instance-config/instance-config.ts";
import { type Raw, readUrl, type Validator } from "../instance-config/validator.ts";
import { bridgeCommand, bridgeSockets, daemonRequest } from "./daemon-bridge.ts";
import {
	blockSecretName,
	INPUT_CHUNK,
	probeHome,
	type RunResult,
	type SandboxBackendDefinition,
	type SandboxDriver,
	type SandboxLayout,
	type SandboxRequestSize,
	type SandboxStartOptions,
} from "./sandbox-parts.ts";

// The WebSocket of Bun takes headers in its second argument. The DOM type of a WebSocket does not know that option, and a
// project that types this file with the DOM library (open-ship-cloud imports the Instance config) sees only that type.
const HeaderWebSocket = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket;

/**
 * The Sandbox service of the `remote` backend, which talks the protocol of docs/steward/remote-sandbox-protocol.md. Only
 * the Instance's own calls to the service use the token: it never enters a Sandbox.
 */
export type RemoteSandboxSettings = ServiceSettings;

/** The variable that holds the bearer token of the Sandbox service when `sandbox.remote.token_env` names none. */
const DEFAULT_REMOTE_SANDBOX_TOKEN_ENV = "REMOTE_SANDBOX_TOKEN";

/** `sandbox.remote`: the URL of the Sandbox service and its bearer token. Both must be set on the `remote` backend. */
function readRemote(v: Validator, sandbox: Raw): SandboxBackendSettingsByName["remote"] | undefined {
	const remote = v.object("sandbox.remote", sandbox.remote ?? {}, ["url", "token_env"]) ?? {};
	const token = v.secret("sandbox.remote.token_env", remote.token_env ?? DEFAULT_REMOTE_SANDBOX_TOKEN_ENV);
	const url = readUrl(v, "sandbox.remote.url", remote.url, "is required on the remote backend: the base URL of the Sandbox service");
	return token && url !== undefined ? { backend: "remote", remote: { url, tokenEnv: token.env, token: token.value } } : undefined;
}

/**
 * The variable of the token of the Sandbox service, as the raw config names it on any backend. The token can start and
 * read every Sandbox of the Instance, so it stays out of each one.
 */
function remoteSecretNames(sandbox: Raw): [name: string, what: string][] {
	return blockSecretName(sandbox, "remote", "token_env", DEFAULT_REMOTE_SANDBOX_TOKEN_ENV, "the remote Sandbox token");
}

export const remoteDefinition: SandboxBackendDefinition<"remote"> = {
	name: "remote",
	read: readRemote,
	ownedKeys: ["remote"],
	acceptedKeys: [],
	refusal: () => undefined,
	secretNames: remoteSecretNames,
	startsFrom: {
		key: undefined,
		default: undefined,
		refusal: "on the remote backend a Sandbox environment has no image, and its setup script prepares the Sandbox",
		shows: () => "base Sandbox of the service",
	},
	sizedBy: "the Sandbox service sets the size of the Sandbox",
	readsSize: "sends it to the Sandbox service as size",
	where: (settings) => settings.remote.url,
	warnings: () => [],
	driver: (settings, dataDir, clock) => remoteDriver(settings.remote, dataDir, clock),
};

/** How long a round waits in all for a create that the service refuses with 429, before the round fails. */
export const CREATE_RETRY_LIMIT_MS = 30 * 60_000;
/** The wait before a retry when a 429 has no `Retry-After` header that the Instance can read. */
const DEFAULT_RETRY_AFTER_MS = 30_000;

/** The stream ids of the first byte of each binary exec frame. */
const STDIN = 0;
const STDOUT = 1;
const STDERR = 2;

/** What the service says about one Sandbox. */
interface SandboxJson {
	readonly id: string;
	readonly environment: string;
	readonly network: string;
}

/** An error answer of the service, with its HTTP status, as `check-config` prints it. */
class RemoteApiError extends Error {
	readonly status: number;
	/** The wait in milliseconds that the `Retry-After` header of the answer asks for, when it has one. */
	readonly retryAfterMs: number | undefined;
	constructor(status: number, message: string, retryAfterMs?: number) {
		super(`Remote Sandbox API error ${status}: ${message}`);
		this.status = status;
		this.retryAfterMs = retryAfterMs;
	}
}

/**
 * Read a `Retry-After` header: a number of seconds or an HTTP date, which `now` (the time of the Instance clock) turns
 * into a wait. Returns the wait in milliseconds, or `undefined` when there is no header.
 */
function parseRetryAfter(header: string | null, now: number): number | undefined {
	if (header === null || header.trim() === "") return undefined;
	if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
	const date = Date.parse(header);
	return Number.isNaN(date) ? undefined : Math.max(date - now, 0);
}

/** What the driver keeps for a Sandbox once it has found its layout: the fixed variables and the bridge socket. */
interface Found {
	readonly fixed: Readonly<Record<string, string>>;
	readonly bridge: string;
}

/** `clock` times the waits after a 429; the default is the system clock. Tests give a clock that they move forward. */
export function remoteDriver(service: RemoteSandboxSettings, dataDir: string, clock?: Clock): SandboxDriver {
	const base = service.url;
	// The time of the Instance clock. The waits after a 429 and their 30-minute limit both use it.
	const now = () => clock?.now() ?? Date.now();
	const authorization = `Bearer ${service.token}`;
	const bridges = bridgeSockets(join(dataDir, "remote"));
	const found = new Map<string, Found>();
	const sandboxUrl = (id: string) => `${base}/v1/sandboxes/${encodeURIComponent(id)}`;
	const fileUrl = (id: string, path: string) => `${sandboxUrl(id)}/files?path=${encodeURIComponent(path)}`;

	/** One call of the service. A status other than 2xx throws a `RemoteApiError`, except a 404 in `allow404`. */
	async function call(method: string, url: string, body?: { json: unknown } | { bytes: Uint8Array }, allow404 = false): Promise<Response | undefined> {
		const headers: Record<string, string> = { authorization };
		let payload: RequestInit["body"];
		if (body && "json" in body) {
			headers["content-type"] = "application/json";
			payload = JSON.stringify(body.json);
		} else if (body) {
			headers["content-type"] = "application/octet-stream";
			payload = body.bytes as Uint8Array<ArrayBuffer>;
		}
		const response = await fetch(url, { method, headers, ...(payload !== undefined && { body: payload }) });
		if (response.ok) return response;
		if (response.status === 404 && allow404) return undefined;
		const text = await response.text();
		let message = text.trim() || response.statusText;
		try {
			const error = (JSON.parse(text) as { error?: unknown }).error;
			if (typeof error === "string") message = error;
		} catch {}
		throw new RemoteApiError(response.status, message, parseRetryAfter(response.headers.get("retry-after"), now()));
	}

	/** The service's record of Sandbox `id`; `undefined` when it has none. */
	async function describe(id: string): Promise<SandboxJson | undefined> {
		const response = await call("GET", sandboxUrl(id), undefined, true);
		return response && ((await response.json()) as SandboxJson);
	}

	/** The body of a create request: the whole Sandbox environment, and `size` only when the round asks for one. */
	function createBody(id: string, environment: SandboxEnvironment, size: SandboxRequestSize | undefined) {
		return {
			id,
			environment: { name: environment.name, setup: environment.setup ?? null, network: environment.network, env: environment.env },
			...(size !== undefined && { size }),
		};
	}

	/**
	 * Create Sandbox `id`. A service at its Sandbox limit answers 429: the create of a round runs again after the
	 * `Retry-After` time, for at most `CREATE_RETRY_LIMIT_MS` in all. Then the round fails with the last 429. That error has
	 * no HTTP status, so the Run does not start the 30 minutes again. The create of the backend check (`check-config`)
	 * throws the 429 at once.
	 */
	async function create(id: string, environment: SandboxEnvironment, { size, check = false }: SandboxStartOptions = {}): Promise<void> {
		const deadline = now() + CREATE_RETRY_LIMIT_MS;
		for (;;) {
			try {
				await call("POST", `${base}/v1/sandboxes`, { json: createBody(id, environment, size) });
				return;
			} catch (error) {
				if (!(error instanceof RemoteApiError) || error.status !== 429 || check) throw error;
				const wait = Math.max(error.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS, 1_000);
				if (now() + wait > deadline) {
					throw new Error(`${error.message}. The Sandbox service refused the create for ${CREATE_RETRY_LIMIT_MS / 60_000} minutes`);
				}
				await new Promise<void>((resolve) => (clock ? clock.setTimer(resolve, wait, true) : setTimeout(resolve, wait).unref()));
			}
		}
	}

	/**
	 * Run a program (no shell) in Sandbox `id` over an exec WebSocket and wait for it. `input` goes to its stdin, then
	 * stdin ends. Throws when the WebSocket closes before the program ends.
	 */
	function command(id: string, argv: readonly string[], options: { cwd?: string; input?: Uint8Array } = {}): Promise<RunResult> {
		return new Promise((resolve, reject) => {
			const ws = openExec(id);
			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			let exitCode: number | undefined;
			ws.onopen = () => {
				ws.send(JSON.stringify({ type: "start", argv, ...(options.cwd !== undefined && { cwd: options.cwd }) }));
				const input = options.input ?? new Uint8Array();
				for (let at = 0; at < input.length; at += INPUT_CHUNK) ws.send(frame(STDIN, input.subarray(at, at + INPUT_CHUNK)));
				ws.send(JSON.stringify({ type: "eof" }));
			};
			ws.onmessage = (event) => {
				if (typeof event.data === "string") {
					const message = JSON.parse(event.data) as { type?: string; code?: unknown };
					if (message.type === "exit" && typeof message.code === "number") exitCode = message.code;
					return;
				}
				const data = Buffer.from(event.data as ArrayBuffer);
				if (data[0] === STDOUT) stdout.push(data.subarray(1));
				else if (data[0] === STDERR) stderr.push(data.subarray(1));
			};
			ws.onclose = () => {
				if (exitCode === undefined) reject(new Error(`The Sandbox service closed the command ${argv[0]} before it ended`));
				else resolve({ exitCode, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
			};
		});
	}

	function openExec(id: string): WebSocket {
		const url = `${sandboxUrl(id)}/exec`.replace(/^http/, "ws");
		const ws = new HeaderWebSocket(url, { headers: { authorization } });
		ws.binaryType = "arraybuffer";
		return ws;
	}

	/** One pi-env client on `socket`: start the daemon in the Sandbox over an exec WebSocket, then pass bytes both ways. */
	async function serveDaemon(socket: Socket, id: string, layout: SandboxLayout): Promise<void> {
		socket.on("error", () => socket.destroy());
		const first = await daemonRequest(socket);
		const ws = openExec(id);
		ws.onmessage = (event) => {
			if (typeof event.data === "string") return;
			const data = Buffer.from(event.data as ArrayBuffer);
			if (data[0] === STDOUT) socket.write(data.subarray(1));
		};
		ws.onclose = () => socket.end();
		ws.onerror = () => socket.destroy();
		socket.on("close", () => ws.close());
		ws.onopen = () => {
			ws.send(JSON.stringify({ type: "start", argv: [layout.daemon, ...first.line.split(" ")], cwd: layout.workspace }));
			if (first.rest.length > 0) ws.send(frame(STDIN, first.rest));
			socket.on("data", (chunk: Buffer) => ws.send(frame(STDIN, chunk)));
			socket.on("end", () => ws.send(JSON.stringify({ type: "eof" })));
			socket.resume();
		};
	}

	return {
		kind: "remote",
		enforcesNetwork: true,
		start: create,
		find: async (id) => (await describe(id)) !== undefined,
		async network(id) {
			const record = await describe(id);
			if (!record) throw new Error(`The Sandbox service has no Sandbox ${id}`);
			return record.network as SandboxNetwork;
		},
		// The service gives each command the variables of the create request and its own fixed variables.
		exec: (id, argv, options) => command(id, argv, { cwd: options.cwd, ...(options.input && { input: options.input }) }),
		async readFile(id, path) {
			const response = await call("GET", fileUrl(id, path), undefined, true);
			return response && new Uint8Array(await response.arrayBuffer());
		},
		async writeFile(id, path, bytes) {
			await call("PUT", fileUrl(id, path), { bytes });
		},
		async destroy(id) {
			bridges.close(id);
			found.delete(id);
			await call("DELETE", sandboxUrl(id), undefined, true);
		},
		/**
		 * One command finds the home folder and PATH of the Sandbox. Open Ship keeps its own files in `~/.open-ship`.
		 * The bridge socket of the coding tools starts here, so `target` can name it.
		 */
		async layout(id) {
			const { layout, fixed } = await probeHome(`The Sandbox ${id}`, (argv) => command(id, argv));
			const bridge = await bridges.ensure(id, (socket) => serveDaemon(socket, id, layout));
			found.set(id, { fixed, bridge });
			return layout;
		},
		target(id, layout, environment) {
			const sandbox = found.get(id);
			if (!sandbox) throw new Error(`The layout of Sandbox ${id} is not known yet`);
			return {
				kind: "daemon",
				id: `sandbox:remote:${id}`,
				cwd: layout.workspace,
				env: { ...environment.env, ...sandbox.fixed },
				command: bridgeCommand(sandbox.bridge),
			};
		},
	};
}

/** A binary exec frame: the stream id, then the bytes. */
function frame(stream: number, bytes: Uint8Array): Buffer {
	return Buffer.concat([Buffer.from([stream]), bytes]);
}

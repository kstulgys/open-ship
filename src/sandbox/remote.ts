// The remote Sandbox backend: one Sandbox on a Sandbox service for each Steward round. The Instance talks to the service
// with the small HTTP protocol of docs/steward/remote-sandbox-protocol.md: create a Sandbox with its Sandbox
// environment, run a command over a WebSocket with streamed output and an exit code, put and get a file (the git
// bundles and the pi-env daemon), and destroy the Sandbox. The code goes in and the commits come out as git bundles, as
// on the other backends, so the Instance still pushes with the app token (ADR 0003).
//
// Only the Instance's own calls to the service carry the bearer token, in the Authorization header. No command and no
// body gets it, and the Instance config refuses a Sandbox environment that names its variable (ADR 0005).
//
// The Sandbox id is the id on the service, so `open` finds the Sandbox of a round after a restart. The coding tools
// reach a pi-env daemon in the Sandbox: the backend joins the Unix socket of the pi-env client (see daemon-bridge.ts) to
// the stdin and stdout of an exec WebSocket that runs the daemon.
//
// For `network: off`, the service must enforce it. The backend reads the network setting back from the service, and when
// the service reports another one, `create`, `open` and `check` throw, so the round stops before the model runs.
import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { Clock } from "../durable/durable.ts";
import type { SandboxEnvironment, SandboxSettings } from "../instance-config/instance-config.ts";
import { bridgeCommand, bridgeSockets, daemonRequest } from "./daemon-bridge.ts";
import { environmentOf } from "./environment.ts";
import {
	checkId,
	discoverHome,
	type HomeLayout,
	type HomeSandboxAccess,
	homeSandbox,
	INPUT_CHUNK,
	provisionHome,
	type RunResult,
	type Sandbox,
	type SandboxBackend,
	type SandboxRequestSize,
} from "./sandbox-parts.ts";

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

interface Output {
	readonly exitCode: number;
	readonly stdout: Buffer;
	readonly stderr: Buffer;
}

/** `clock` times the waits after a 429; the default is the system clock. Tests give a clock that they move forward. */
export function remoteBackend(settings: SandboxSettings, dataDir: string, clock?: Clock): SandboxBackend {
	const service = settings.remote;
	if (!service) throw new Error("The remote backend needs sandbox.remote settings");
	const base = service.url;
	// The time of the Instance clock. The waits after a 429 and their 30-minute limit both use it.
	const now = () => clock?.now() ?? Date.now();
	const authorization = `Bearer ${service.token}`;
	const bridges = bridgeSockets(join(dataDir, "remote"));
	const sandboxUrl = (id: string) => `${base}/v1/sandboxes/${encodeURIComponent(id)}`;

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

	/** Destroy Sandbox `id`. A Sandbox that is already gone is no error. */
	async function destroy(id: string): Promise<void> {
		await call("DELETE", sandboxUrl(id), undefined, true);
	}

	/** Throw when the service does not report the network of `environment`, so `network: off` never runs with the network on. */
	function confirmNetwork(sandbox: SandboxJson, environment: SandboxEnvironment): void {
		if (environment.network === "off" && sandbox.network !== "off") {
			throw new Error(`network: off, but the Sandbox service reports network ${String(sandbox.network)}`);
		}
	}

	/** The body of a create request. `size` is there only when the round asks for one. */
	function createBody(id: string, environment: SandboxEnvironment, size: SandboxRequestSize | undefined) {
		return {
			id,
			environment: { name: environment.name, setup: environment.setup ?? null, network: environment.network, env: environment.env },
			...(size !== undefined && { size }),
		};
	}

	async function createRemote(id: string, environment: SandboxEnvironment, size?: SandboxRequestSize): Promise<void> {
		const response = await call("POST", `${base}/v1/sandboxes`, { json: createBody(id, environment, size) });
		try {
			confirmNetwork((await response!.json()) as SandboxJson, environment);
		} catch (error) {
			await destroy(id).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * Create the Sandbox of a round. A service at its Sandbox limit answers 429: the create runs again after the
	 * `Retry-After` time, for at most `CREATE_RETRY_LIMIT_MS` in all. Then the round fails with the last 429. That error has
	 * no HTTP status, so the Run does not start the 30 minutes again.
	 */
	async function createForRound(id: string, environment: SandboxEnvironment, size?: SandboxRequestSize): Promise<void> {
		const deadline = now() + CREATE_RETRY_LIMIT_MS;
		for (;;) {
			try {
				return await createRemote(id, environment, size);
			} catch (error) {
				if (!(error instanceof RemoteApiError) || error.status !== 429) throw error;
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
	function command(id: string, argv: readonly string[], options: { cwd?: string; input?: Uint8Array } = {}): Promise<Output> {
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
				else resolve({ exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
			};
		});
	}

	function openExec(id: string): WebSocket {
		const url = `${sandboxUrl(id)}/exec`.replace(/^http/, "ws");
		const ws = new WebSocket(url, { headers: { authorization } });
		ws.binaryType = "arraybuffer";
		return ws;
	}

	/** Where things are in Sandbox `id`. The ready file comes with a file read. */
	function discover(id: string): Promise<{ layout: HomeLayout; readyFor: string | undefined }> {
		return discoverHome(
			`Sandbox ${id}`,
			(argv) => run(id, argv),
			async (path) => {
				const ready = await readBytes(id, path, true);
				return ready && Buffer.from(ready).toString("utf8");
			},
		);
	}

	async function readBytes(id: string, path: string, allow404 = false): Promise<Uint8Array | undefined> {
		const response = await call("GET", `${sandboxUrl(id)}/files?path=${encodeURIComponent(path)}`, undefined, allow404);
		return response && new Uint8Array(await response.arrayBuffer());
	}

	async function writeBytes(id: string, path: string, bytes: Uint8Array): Promise<void> {
		await call("PUT", `${sandboxUrl(id)}/files?path=${encodeURIComponent(path)}`, { bytes });
	}

	async function run(id: string, argv: readonly string[], cwd?: string): Promise<RunResult> {
		const r = await command(id, argv, { ...(cwd !== undefined && { cwd }) });
		return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") };
	}

	async function runOrThrow(id: string, argv: readonly string[], cwd: string): Promise<string> {
		const r = await run(id, argv, cwd);
		if (r.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in the Sandbox: ${(r.stderr || r.stdout).trim()}`);
		return r.stdout.trim();
	}

	/** One pi-env client on `socket`: start the daemon in the Sandbox over an exec WebSocket, then pass bytes both ways. */
	async function serveDaemon(socket: Socket, id: string, layout: HomeLayout): Promise<void> {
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

	/** Commands, file reads and file writes in Sandbox `id`. The service gives each command the Sandbox environment. */
	function access(id: string): HomeSandboxAccess {
		return {
			run: (argv, cwd) => run(id, argv, cwd),
			readBytes: async (path) => (await readBytes(id, path))!,
			writeBytes: (path, bytes) => writeBytes(id, path, bytes),
		};
	}

	async function sandboxFor(id: string, layout: HomeLayout, environment: SandboxEnvironment): Promise<Sandbox> {
		const bridge = await bridges.ensure(id, (socket) => serveDaemon(socket, id, layout));
		return homeSandbox({
			backend: "remote",
			id,
			layout,
			environment,
			access: access(id),
			command: bridgeCommand(bridge),
			async dispose() {
				bridges.close(id);
				await destroy(id);
			},
		});
	}

	async function open(id: string, given?: SandboxEnvironment): Promise<Sandbox | undefined> {
		checkId(id);
		const record = await describe(id);
		if (!record) return undefined;
		const environment = given ?? environmentOf(settings, record.environment);
		if (!environment) return undefined;
		// After a restart, the service must still report the network off. When it does not, the Sandbox is destroyed.
		try {
			confirmNetwork(record, environment);
		} catch (error) {
			bridges.close(id);
			await destroy(id).catch(() => undefined);
			throw error;
		}
		const { layout, readyFor } = await discover(id);
		if (readyFor === undefined) return undefined;
		return sandboxFor(id, layout, environment);
	}

	return {
		kind: "remote",
		open,
		async destroy(id) {
			checkId(id);
			bridges.close(id);
			await destroy(id);
		},
		async check(environment) {
			const id = `check-${randomBytes(6).toString("hex")}`;
			await createRemote(id, environment);
			try {
				const { layout } = await discover(id);
				return await runOrThrow(id, ["git", "--version"], layout.home);
			} finally {
				await destroy(id).catch(() => undefined);
			}
		},
		async create(spec) {
			const opened = await open(spec.id, spec.environment);
			if (opened) return opened;
			const environment = spec.environment;
			// A Sandbox that a crash left half-made is destroyed first.
			bridges.close(spec.id);
			await destroy(spec.id);
			await createForRound(spec.id, environment, spec.size);
			try {
				const { layout } = await discover(spec.id);
				await provisionHome(access(spec.id), layout, spec, environment, "Sandbox");
				return await sandboxFor(spec.id, layout, environment);
			} catch (error) {
				await destroy(spec.id).catch(() => undefined);
				throw error;
			}
		},
	};
}

/** A binary exec frame: the stream id, then the bytes. */
function frame(stream: number, bytes: Uint8Array): Buffer {
	return Buffer.concat([Buffer.from([stream]), bytes]);
}

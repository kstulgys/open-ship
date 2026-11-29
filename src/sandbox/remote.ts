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
import { readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { packagedDaemon } from "@earendil-works/pi-env";
import type { SandboxEnvironment, SandboxSettings } from "../instance-config/instance-config.ts";
import { bridgeCommand, bridgeSockets, daemonRequest } from "./daemon-bridge.ts";
import {
	checkId,
	checkout,
	daemonArch,
	environmentOf,
	INPUT_CHUNK,
	mustEnvironment,
	type RunResult,
	type Sandbox,
	type SandboxBackend,
	sandboxOf,
} from "./sandbox-parts.ts";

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

/** Where things are in one Sandbox. Every command runs as the Sandbox's own user, so they are all in its home folder. */
interface Layout {
	readonly home: string;
	/** The fixed variables of each command: the Sandbox's own PATH and home. They win over the variables of the Sandbox environment. */
	readonly env: Readonly<Record<string, string>>;
	readonly workspace: string;
	readonly daemon: string;
	readonly tmp: string;
	/** A file that `create` writes last, with the name of the Sandbox environment, so a half-made Sandbox is never taken for a ready one. */
	readonly ready: string;
}

/** The folder in the Sandbox's home folder where Open Ship keeps its own files. */
const OWN_FOLDER = ".open-ship";

function layoutOf(home: string, path: string): Layout {
	const own = `${home}/${OWN_FOLDER}`;
	return {
		home,
		env: { PATH: path, HOME: home, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0" },
		workspace: `${home}/workspace`,
		daemon: `${own}/pi-env`,
		tmp: `${own}/tmp`,
		ready: `${own}/ready`,
	};
}

/** An error answer of the service, with its HTTP status, as `check-config` prints it. */
class RemoteApiError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(`Remote Sandbox API error ${status}: ${message}`);
		this.status = status;
	}
}

interface Output {
	readonly exitCode: number;
	readonly stdout: Buffer;
	readonly stderr: Buffer;
}

export function remoteBackend(settings: SandboxSettings, dataDir: string): SandboxBackend {
	const service = settings.remote;
	if (!service) throw new Error("The remote backend needs sandbox.remote settings");
	const base = service.url;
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
		throw new RemoteApiError(response.status, message);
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

	async function createRemote(id: string, environment: SandboxEnvironment): Promise<void> {
		const response = await call("POST", `${base}/v1/sandboxes`, {
			json: {
				id,
				environment: { name: environment.name, setup: environment.setup ?? null, network: environment.network, env: environment.env },
			},
		});
		try {
			confirmNetwork((await response!.json()) as SandboxJson, environment);
		} catch (error) {
			await destroy(id).catch(() => undefined);
			throw error;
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

	/**
	 * Where things are in Sandbox `id`, from one command that gets the Sandbox's own home folder and PATH, and the Sandbox
	 * environment that its ready file names. `readyFor` is `undefined` when the Sandbox has no ready file: it is half-made.
	 */
	async function discover(id: string): Promise<{ layout: Layout; readyFor: string | undefined }> {
		const r = await command(id, ["sh", "-c", 'printf "%s\\n%s\\n" "$HOME" "$PATH"']);
		if (r.exitCode !== 0) throw new Error(`The Sandbox ${id} did not answer: ${r.stderr.toString("utf8").trim()}`);
		const [home = "", path = ""] = r.stdout.toString("utf8").split("\n");
		if (!home.startsWith("/")) throw new Error(`The Sandbox ${id} has no home folder`);
		const layout = layoutOf(home, path);
		const ready = await readBytes(id, layout.ready, true);
		return { layout, readyFor: ready && Buffer.from(ready).toString("utf8").trim() };
	}

	async function readBytes(id: string, path: string, allow404 = false): Promise<Uint8Array | undefined> {
		const response = await call("GET", `${sandboxUrl(id)}/files?path=${encodeURIComponent(path)}`, undefined, allow404);
		return response && new Uint8Array(await response.arrayBuffer());
	}

	async function writeBytes(id: string, path: string, bytes: Uint8Array): Promise<void> {
		await call("PUT", `${sandboxUrl(id)}/files?path=${encodeURIComponent(path)}`, { bytes });
	}

	async function run(id: string, argv: readonly string[], cwd: string): Promise<RunResult> {
		const r = await command(id, argv, { cwd });
		return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") };
	}

	async function runOrThrow(id: string, argv: readonly string[], cwd: string): Promise<string> {
		const r = await run(id, argv, cwd);
		if (r.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in the Sandbox: ${(r.stderr || r.stdout).trim()}`);
		return r.stdout.trim();
	}

	/** One pi-env client on `socket`: start the daemon in the Sandbox over an exec WebSocket, then pass bytes both ways. */
	async function serveDaemon(socket: Socket, id: string, layout: Layout): Promise<void> {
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

	async function sandboxFor(id: string, layout: Layout, environment: SandboxEnvironment): Promise<Sandbox> {
		const bridge = await bridges.ensure(id, (socket) => serveDaemon(socket, id, layout));
		return sandboxOf({
			id,
			target: {
				kind: "daemon",
				id: `sandbox:remote:${id}`,
				cwd: layout.workspace,
				env: { ...environment.env, ...layout.env },
				command: bridgeCommand(bridge),
			},
			environment,
			run: (argv) => run(id, argv, layout.workspace),
			readBytes: async (path) => (await readBytes(id, path))!,
			writeBytes: (path, bytes) => writeBytes(id, path, bytes),
			tmp: layout.tmp,
			async dispose() {
				bridges.close(id);
				await destroy(id);
			},
		});
	}

	async function open(id: string): Promise<Sandbox | undefined> {
		checkId(id);
		const record = await describe(id);
		if (!record) return undefined;
		const environment = environmentOf(settings, record.environment);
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
			const opened = await open(spec.id);
			if (opened) return opened;
			const environment = mustEnvironment(settings, spec.environment);
			// A Sandbox that a crash left half-made is destroyed first.
			bridges.close(spec.id);
			await destroy(spec.id);
			await createRemote(spec.id, environment);
			try {
				const { layout } = await discover(spec.id);
				await runOrThrow(spec.id, ["mkdir", "-p", layout.workspace, layout.tmp], layout.home);
				const arch = daemonArch(await runOrThrow(spec.id, ["uname", "-m"], layout.home));
				await writeBytes(spec.id, layout.daemon, await readFile(packagedDaemon({ platform: "linux", arch })));
				await runOrThrow(spec.id, ["chmod", "755", layout.daemon], layout.home);
				const bundle = `${layout.tmp}/open-ship-import.bundle`;
				await writeBytes(spec.id, bundle, spec.bundle);
				await checkout((argv) => run(spec.id, argv, layout.workspace), bundle, spec);
				await runOrThrow(spec.id, ["rm", "-f", bundle], layout.home);
				await writeBytes(spec.id, layout.ready, Buffer.from(`${environment.name}\n`));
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

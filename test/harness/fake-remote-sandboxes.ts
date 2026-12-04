// A fake remote Sandbox service for tests: the HTTP protocol of the `remote` Sandbox backend, as
// docs/steward/remote-sandbox-protocol.md describes it. Each Sandbox is a folder on the test host, and each command runs
// as a real process there, so the code bundle, the setup script and the pi-env daemon run as they would on a real
// service. It is no sandbox: the processes run as the test user, and it cannot turn the network off. The opt-in test
// against a real service is in test/remote-contract.test.ts.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type WebSocket, WebSocketServer } from "ws";

/** The stream ids of the first byte of each binary exec frame. */
const STDIN = 0;
const STDOUT = 1;
const STDERR = 2;

/** The Sandbox environment that a create request sends. */
export interface FakeRemoteEnvironment {
	readonly name: string;
	readonly setup: string | null;
	readonly network: "on" | "off";
	readonly env: Readonly<Record<string, string>>;
}

/** The Sandbox sizes that the fake knows. A create request with another size gets 400. */
export const FAKE_REMOTE_SIZES = ["small", "standard", "large"] as const;

/** One create request, as the service got it. `size` is there only when the request has it. */
export interface FakeRemoteCreate {
	readonly id: string;
	readonly environment: FakeRemoteEnvironment;
	readonly size?: string;
}

/** One create request and the status of its answer. `at` is the time of the service's clock. */
export interface FakeRemoteCreateRequest {
	readonly id: string;
	readonly status: number;
	readonly at: number;
}

/** One command that a Sandbox ran, as the exec request gave it. */
export interface FakeRemoteExec {
	readonly sandbox: string;
	readonly argv: readonly string[];
	readonly cwd: string | undefined;
	/** The whole request URL, with its query. */
	readonly url: string;
	/** Bytes the command got on stdin. */
	stdinBytes: number;
}

interface FakeSandbox {
	readonly id: string;
	readonly home: string;
	readonly environment: FakeRemoteEnvironment;
	readonly processes: Set<ChildProcess>;
}

export class FakeRemoteSandboxes {
	readonly #server: Server;
	readonly #sockets: WebSocketServer;
	readonly #root: string;
	readonly #sandboxes = new Map<string, FakeSandbox>();
	/** The token that the service takes. Any other token gets 401. */
	token: string;
	/** Each create request, in order. */
	readonly created: FakeRemoteCreate[] = [];
	/** The id of each Sandbox destroyed, in order. */
	readonly destroyed: string[] = [];
	/** Each command that a Sandbox ran, in order. */
	readonly execs: FakeRemoteExec[] = [];
	/** The Authorization header of each request, in order. */
	readonly authorizations: string[] = [];
	/** The body of each request that is not a file, in order, as text. */
	readonly bodies: string[] = [];
	/** When set, the service reports this network for each Sandbox, as a service that did not apply the setting would. */
	reportedNetwork: "on" | "off" | undefined;
	/** How many of the next create requests get 429, as a service at its Sandbox limit answers. */
	refuseCreates = 0;
	/** How many of the next destroy requests get 500 and remove nothing, as a service with an outage answers. */
	refuseDestroys = 0;
	/** When set, the service holds at most this many Sandboxes, and answers 429 to the create of another one. */
	sandboxLimit: number | undefined;
	/** The `Retry-After` header of a 429 answer; `undefined` sends none. */
	retryAfter: string | undefined = "60";
	/** Each create request with the status of its answer, in order. A 429 is here and not in `created`. */
	readonly createRequests: FakeRemoteCreateRequest[] = [];
	/** The clock of the service, for the `at` of each create request. Tests give the Instance clock. */
	now: () => number = () => Date.now();

	private constructor(root: string, token: string) {
		this.#root = root;
		this.token = token;
		this.#server = createServer((request, response) => {
			this.#handle(request, response).catch((error: Error) => send(response, 500, { error: error.message }));
		});
		this.#sockets = new WebSocketServer({ noServer: true });
		this.#server.on("upgrade", (request, socket, head) => {
			const sandbox = this.#authorized(request) ? this.#sandboxOfExec(request.url ?? "") : undefined;
			if (!sandbox) {
				socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				return;
			}
			this.#sockets.handleUpgrade(request, socket, head, (ws) => this.#exec(sandbox, request.url ?? "", ws));
		});
	}

	static async start(token: string, port = 0): Promise<FakeRemoteSandboxes> {
		const fake = new FakeRemoteSandboxes(await mkdtemp(join(tmpdir(), "open-ship-fake-remote-")), token);
		await new Promise<void>((resolve) => fake.#server.listen(port, "127.0.0.1", resolve));
		return fake;
	}

	get url(): string {
		return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
	}

	/** The ids of the Sandboxes that exist now. */
	live(): string[] {
		return [...this.#sandboxes.keys()];
	}

	/** Make a Sandbox, as an earlier Instance process would have, without the protocol. */
	async add(id: string, environment: FakeRemoteEnvironment): Promise<string> {
		return (await this.#create(id, environment)).home;
	}

	async close(): Promise<void> {
		for (const id of this.live()) await this.#remove(id);
		for (const ws of this.#sockets.clients) ws.terminate();
		await new Promise<void>((resolve) => this.#sockets.close(() => resolve()));
		this.#server.closeAllConnections();
		await new Promise<void>((resolve) => this.#server.close(() => resolve()));
		await rm(this.#root, { recursive: true, force: true });
	}

	#authorized(request: IncomingMessage): boolean {
		const header = request.headers.authorization ?? "";
		this.authorizations.push(header);
		return header === `Bearer ${this.token}`;
	}

	async #create(id: string, environment: FakeRemoteEnvironment): Promise<FakeSandbox> {
		const home = join(this.#root, id, "home");
		await mkdir(home, { recursive: true });
		const sandbox: FakeSandbox = { id, home, environment, processes: new Set<ChildProcess>() };
		this.#sandboxes.set(id, sandbox);
		return sandbox;
	}

	async #remove(id: string): Promise<void> {
		const sandbox = this.#sandboxes.get(id);
		if (!sandbox) return;
		this.#sandboxes.delete(id);
		// Recorded with the delete, so a test that sees the Sandbox gone from live() also sees it here.
		this.destroyed.push(id);
		for (const child of sandbox.processes) child.kill("SIGKILL");
		await rm(join(this.#root, id), { recursive: true, force: true });
	}

	#json(sandbox: FakeSandbox) {
		return {
			id: sandbox.id,
			environment: sandbox.environment.name,
			network: this.reportedNetwork ?? sandbox.environment.network,
		};
	}

	#sandboxOfExec(url: string): FakeSandbox | undefined {
		const match = /^\/v1\/sandboxes\/([^/?]+)\/exec(\?|$)/.exec(url);
		return match ? this.#sandboxes.get(decodeURIComponent(match[1]!)) : undefined;
	}

	async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const bytes = await body(request);
		// File bodies are code bundles and the daemon, which can be large: only the JSON bodies are kept.
		if (!(request.url ?? "").includes("/files")) this.bodies.push(bytes.toString("utf8"));
		if (!this.#authorized(request)) return send(response, 401, { error: "authentication failed" });
		const url = new URL(request.url ?? "/", this.url);
		const path = url.pathname;
		if (request.method === "GET" && path === "/v1/sandboxes") {
			return send(response, 200, { sandboxes: [...this.#sandboxes.values()].map((s) => this.#json(s)) });
		}
		if (request.method === "POST" && path === "/v1/sandboxes") {
			const { id, environment, size } = JSON.parse(bytes.toString("utf8")) as FakeRemoteCreate;
			if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id ?? "")) return send(response, 400, { error: "invalid sandbox id" });
			if (size !== undefined && !(FAKE_REMOTE_SIZES as readonly string[]).includes(size)) {
				return send(response, 400, { error: `unknown sandbox size ${String(size)}` });
			}
			const full = this.sandboxLimit !== undefined && !this.#sandboxes.has(id) && this.#sandboxes.size >= this.sandboxLimit;
			if (this.refuseCreates > 0 || full) {
				if (!full) this.refuseCreates--;
				this.createRequests.push({ id, status: 429, at: this.now() });
				const headers: Record<string, string> = this.retryAfter === undefined ? {} : { "retry-after": this.retryAfter };
				return send(response, 429, { error: "sandbox limit reached" }, headers);
			}
			if (this.#sandboxes.has(id)) return send(response, 409, { error: "sandbox already exists" });
			this.createRequests.push({ id, status: 201, at: this.now() });
			this.created.push({ id, environment, ...(size !== undefined && { size }) });
			return send(response, 201, this.#json(await this.#create(id, environment)));
		}
		const match = /^\/v1\/sandboxes\/([^/]+)(\/.*)?$/.exec(path);
		const sandbox = match ? this.#sandboxes.get(decodeURIComponent(match[1]!)) : undefined;
		if (!match || !sandbox) return send(response, 404, { error: "sandbox not found" });
		const rest = match[2] ?? "";
		if (request.method === "GET" && rest === "") return send(response, 200, this.#json(sandbox));
		if (request.method === "DELETE" && rest === "") {
			if (this.refuseDestroys > 0) {
				this.refuseDestroys--;
				return send(response, 500, { error: "destroy refused" });
			}
			await this.#remove(sandbox.id);
			response.writeHead(204).end();
			return;
		}
		const file = url.searchParams.get("path") ?? "";
		if (rest === "/files" && !file.startsWith("/")) return send(response, 400, { error: "path must be absolute" });
		if (request.method === "PUT" && rest === "/files") {
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, bytes);
			response.writeHead(204).end();
			return;
		}
		if (request.method === "GET" && rest === "/files") {
			const content = await readFile(file).catch(() => undefined);
			if (!content) return send(response, 404, { error: "file not found" });
			response.writeHead(200, { "content-type": "application/octet-stream" }).end(content);
			return;
		}
		send(response, 404, { error: `no fake for ${request.method} ${rest}` });
	}

	/** Run one exec request: the argv and cwd of its first message, joined to the WebSocket frames. */
	#exec(sandbox: FakeSandbox, url: string, ws: WebSocket): void {
		let child: ChildProcess | undefined;
		let record: FakeRemoteExec | undefined;
		const frame = (id: number, data: Uint8Array) => {
			if (ws.readyState === ws.OPEN) ws.send(Buffer.concat([Buffer.from([id]), data]));
		};
		const exit = (code: number) => {
			if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "exit", code }));
			ws.close();
		};
		ws.on("message", (data: Buffer, binary: boolean) => {
			if (!binary) {
				const message = JSON.parse(data.toString("utf8")) as { type?: string; argv?: string[]; cwd?: string };
				if (message.type === "start" && !child) {
					const argv = message.argv ?? [];
					record = { sandbox: sandbox.id, argv, cwd: message.cwd, url, stdinBytes: 0 };
					this.execs.push(record);
					// The fixed variables of the service win over a variable of the same name in the Sandbox environment.
					const env = {
						...sandbox.environment.env,
						HOME: sandbox.home,
						PATH: process.env.PATH ?? "/usr/bin:/bin",
						LANG: "C.UTF-8",
						GIT_TERMINAL_PROMPT: "0",
					};
					const started = spawn(argv[0]!, argv.slice(1), { cwd: message.cwd ?? sandbox.home, env, stdio: ["pipe", "pipe", "pipe"] });
					child = started;
					sandbox.processes.add(started);
					started.stdout.on("data", (chunk: Buffer) => frame(STDOUT, chunk));
					started.stderr.on("data", (chunk: Buffer) => frame(STDERR, chunk));
					started.stdin.on("error", () => undefined);
					started.on("error", (error) => {
						frame(STDERR, Buffer.from(`${error.message}\n`));
						exit(127);
					});
					started.on("close", (code, signal) => {
						sandbox.processes.delete(started);
						exit(signal ? 128 + 9 : (code ?? 1));
					});
				} else if (message.type === "eof") child?.stdin?.end();
				return;
			}
			if (data[0] === STDIN && child && record) {
				record.stdinBytes += data.length - 1;
				child.stdin?.write(data.subarray(1));
			}
		});
		// The service stops a command when its WebSocket closes.
		ws.on("close", () => {
			if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		});
	}
}

function send(response: ServerResponse, status: number, json: unknown, headers: Record<string, string> = {}): void {
	response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(json));
}

async function body(request: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
}

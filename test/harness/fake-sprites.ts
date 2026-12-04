// A fake Sprites API for tests: the REST calls and the exec WebSocket of api.sprites.dev that the sprites Sandbox
// backend uses. Each Sprite is a folder on the test host, and each exec runs a real process there, so the code bundle,
// the setup script and the pi-env daemon run as they would in a Sprite. It is no sandbox: the processes run as the
// test user. The opt-in test against real Sprites is in test/sprites-contract.test.ts.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type WebSocket, WebSocketServer } from "ws";

/** The stream ids of the first byte of each binary exec frame. */
const STDIN = 0;
const STDOUT = 1;
const STDERR = 2;
const EXIT = 3;
const STDIN_EOF = 4;

/** One network policy that the API got for a Sprite. */
export interface FakePolicyUpdate {
	readonly sprite: string;
	readonly policy: unknown;
	/** How many commands the Sprite ran before it got the policy. */
	readonly execsBefore: number;
}

/** One command that a Sprite ran, as the exec request gave it. */
export interface FakeSpriteExec {
	readonly sprite: string;
	readonly argv: readonly string[];
	/** The variables of the request; `undefined` when it sent none and the Sprite's own environment applied. */
	readonly env: Readonly<Record<string, string>> | undefined;
	readonly cwd: string | undefined;
	/** The whole request URL, with its query. */
	readonly url: string;
	/** The `max_run_after_disconnect` of the request: how long the command may run on after its WebSocket closes. */
	readonly maxRunAfterDisconnect: string | undefined;
	/** Bytes the command got on stdin. */
	stdinBytes: number;
}

interface FakeSprite {
	readonly name: string;
	readonly home: string;
	readonly processes: Set<ChildProcess>;
	/** The network policy that the Sprite has. A new Sprite has the empty policy, which means no limit. */
	policy: unknown;
}

export class FakeSprites {
	readonly #server: Server;
	readonly #sockets: WebSocketServer;
	readonly #root: string;
	readonly #sprites = new Map<string, FakeSprite>();
	/** The token that the API takes. Any other token gets 401. */
	token: string;
	/** The name of each Sprite created, in order. */
	readonly created: string[] = [];
	/** The name of each Sprite deleted, in order. */
	readonly deleted: string[] = [];
	/** Each command that a Sprite ran, in order. */
	readonly execs: FakeSpriteExec[] = [];
	/** The Authorization header of each request, in order. */
	readonly authorizations: string[] = [];
	/** Each network policy that the API got, in order. */
	readonly policyUpdates: FakePolicyUpdate[] = [];
	/**
	 * When set, the API reports this network policy for each Sprite instead of the policy that the Sprite has, as a
	 * Sprite that did not apply its policy would.
	 */
	reportedPolicy: unknown;
	/** When set, the API holds at most this many Sprites, and answers 429 to the create of another one. */
	spriteLimit: number | undefined;

	private constructor(root: string, token: string) {
		this.#root = root;
		this.token = token;
		this.#server = createServer((request, response) => {
			this.#handle(request, response).catch((error: Error) => send(response, 500, { error: error.message }));
		});
		this.#sockets = new WebSocketServer({ noServer: true });
		this.#server.on("upgrade", (request, socket, head) => {
			const sprite = this.#authorized(request) ? this.#spriteOfExec(request.url ?? "") : undefined;
			if (!sprite) {
				socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				return;
			}
			this.#sockets.handleUpgrade(request, socket, head, (ws) => this.#exec(sprite, request.url ?? "", ws));
		});
	}

	static async start(token: string): Promise<FakeSprites> {
		const fake = new FakeSprites(await mkdtemp(join(tmpdir(), "open-ship-fake-sprites-")), token);
		await new Promise<void>((resolve) => fake.#server.listen(0, "127.0.0.1", resolve));
		return fake;
	}

	get url(): string {
		return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
	}

	/** The names of the Sprites that exist now. */
	live(): string[] {
		return [...this.#sprites.keys()];
	}

	/** The home folder of a Sprite on the test host. */
	home(name: string): string {
		const sprite = this.#sprites.get(name);
		if (!sprite) throw new Error(`No fake Sprite ${name}`);
		return sprite.home;
	}

	/** Make a Sprite, as an earlier Instance process would have, without the API. */
	async add(name: string): Promise<string> {
		return (await this.#create(name)).home;
	}

	async close(): Promise<void> {
		for (const name of this.live()) await this.#remove(name);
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

	async #create(name: string): Promise<FakeSprite> {
		const home = join(this.#root, name, "home");
		await mkdir(home, { recursive: true });
		const sprite: FakeSprite = { name, home, processes: new Set<ChildProcess>(), policy: { rules: [] } };
		this.#sprites.set(name, sprite);
		this.created.push(name);
		return sprite;
	}

	async #remove(name: string): Promise<void> {
		const sprite = this.#sprites.get(name);
		if (!sprite) return;
		this.#sprites.delete(name);
		for (const child of sprite.processes) child.kill("SIGKILL");
		await rm(join(this.#root, name), { recursive: true, force: true });
		this.deleted.push(name);
	}

	#spriteOfExec(url: string): FakeSprite | undefined {
		const match = /^\/v1\/sprites\/([^/?]+)\/exec\?/.exec(url);
		return match ? this.#sprites.get(decodeURIComponent(match[1]!)) : undefined;
	}

	async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (!this.#authorized(request)) return send(response, 401, { error: "authentication failed" });
		const url = new URL(request.url ?? "/", this.url);
		const path = url.pathname;
		if (request.method === "POST" && path === "/v1/sprites") {
			const { name } = JSON.parse(await body(request)) as { name: string };
			// A name longer than 63 characters or with other characters than a-z, 0-9 and - is refused here, as by a DNS label.
			if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) return send(response, 400, { error: "invalid sprite name" });
			if (this.#sprites.has(name)) return send(response, 409, { error: "sprite already exists" });
			if (this.spriteLimit !== undefined && this.#sprites.size >= this.spriteLimit) {
				return send(response, 429, { error: `sprite limit reached: the organization holds ${this.spriteLimit} Sprites` });
			}
			await this.#create(name);
			return send(response, 201, spriteJson(name));
		}
		const match = /^\/v1\/sprites\/([^/]+)(\/.*)?$/.exec(path);
		const sprite = match ? this.#sprites.get(decodeURIComponent(match[1]!)) : undefined;
		if (!match || !sprite) return send(response, 404, { error: "sprite not found" });
		const rest = match[2] ?? "";
		if (request.method === "GET" && rest === "") return send(response, 200, spriteJson(sprite.name));
		if (request.method === "DELETE" && rest === "") {
			await this.#remove(sprite.name);
			response.writeHead(204).end();
			return;
		}
		if (request.method === "GET" && rest === "/policy/network") return send(response, 200, this.reportedPolicy ?? sprite.policy);
		if (request.method === "POST" && rest === "/policy/network") {
			sprite.policy = JSON.parse(await body(request));
			const execsBefore = this.execs.filter((e) => e.sprite === sprite.name).length;
			this.policyUpdates.push({ sprite: sprite.name, policy: sprite.policy, execsBefore });
			response.writeHead(204).end();
			return;
		}
		if (request.method === "GET" && rest === "/fs/read") {
			const bytes = await readFile(url.searchParams.get("path") ?? "").catch(() => undefined);
			if (!bytes) return send(response, 404, { error: "file not found" });
			response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
			return;
		}
		send(response, 404, { error: `no fake for ${request.method} ${rest}` });
	}

	/** Run one exec request: the argv of its `cmd` parameters, with its `env` and `dir`, joined to the WebSocket frames. */
	#exec(sprite: FakeSprite, url: string, ws: WebSocket): void {
		const query = new URL(url, this.url).searchParams;
		const argv = query.getAll("cmd");
		const envParams = query.getAll("env");
		const env =
			envParams.length > 0
				? Object.fromEntries(envParams.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]))
				: undefined;
		const cwd = query.get("dir") ?? undefined;
		const maxRunAfterDisconnect = query.get("max_run_after_disconnect") ?? undefined;
		const record: FakeSpriteExec = { sprite: sprite.name, argv, env, cwd, url, maxRunAfterDisconnect, stdinBytes: 0 };
		this.execs.push(record);
		const frame = (id: number, data: Uint8Array) => {
			if (ws.readyState === ws.OPEN) ws.send(Buffer.concat([Buffer.from([id]), data]));
		};
		// With no variables, the command gets the Sprite's own environment: its home and the PATH of the test host.
		const own = { HOME: sprite.home, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" };
		const child = spawn(query.get("path") ?? argv[0]!, argv.slice(1), {
			cwd: cwd ?? sprite.home,
			env: env ?? own,
			stdio: ["pipe", "pipe", "pipe"],
		});
		sprite.processes.add(child);
		child.stdout.on("data", (chunk: Buffer) => frame(STDOUT, chunk));
		child.stderr.on("data", (chunk: Buffer) => frame(STDERR, chunk));
		child.stdin.on("error", () => undefined);
		child.on("error", (error) => {
			frame(STDERR, Buffer.from(`${error.message}\n`));
			frame(EXIT, Buffer.from([127]));
			ws.close();
		});
		child.on("close", (code, signal) => {
			sprite.processes.delete(child);
			frame(EXIT, Buffer.from([signal ? 128 + 9 : (code ?? 1) & 255]));
			ws.close();
		});
		ws.on("message", (data: Buffer, binary: boolean) => {
			if (!binary) {
				const message = JSON.parse(data.toString("utf8")) as { type?: string; signal?: NodeJS.Signals };
				if (message.type === "signal") child.kill(message.signal ?? "SIGTERM");
				return;
			}
			if (data[0] === STDIN) {
				record.stdinBytes += data.length - 1;
				child.stdin.write(data.subarray(1));
			} else if (data[0] === STDIN_EOF) child.stdin.end();
		});
		// The fake stops a command when its WebSocket closes, so no process outlives a test.
		ws.on("close", () => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		});
	}
}

function spriteJson(name: string) {
	return { id: `sprite-${name}`, name, organization: "fake", status: "running", url: `https://${name}.sprites.invalid` };
}

function send(response: ServerResponse, status: number, json: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
}

async function body(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

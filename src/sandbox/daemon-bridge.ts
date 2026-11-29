// The local end of the pi-env daemon of a remote Sandbox. The pi-env client starts a small local program that sends
// its arguments as the first line, then joins its stdin and stdout to a Unix socket of the backend. The backend serves
// that socket and joins it to the daemon in the Sandbox, which the e2b and sprites backends reach through their own
// APIs.
import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

/**
 * The local program that the pi-env client starts: it sends its arguments (`serve --token <hex>`) as the first line,
 * then joins its stdin and stdout to the Unix socket in its first argument.
 */
export const BRIDGE_CLIENT = [
	'const s = require("node:net").connect(process.argv[1]);',
	's.write(process.argv.slice(2).join(" ") + "\\n");',
	"process.stdin.pipe(s);",
	"s.pipe(process.stdout);",
	's.on("close", () => process.exit(0));',
	's.on("error", () => process.exit(1));',
].join(" ");

/** The command that starts the local program for the socket at `path`. `env -i`: it gets none of the Instance environment. */
export function bridgeCommand(path: string): string[] {
	return ["env", "-i", process.execPath, "-e", BRIDGE_CLIENT, path];
}

/** The first line of a pi-env client: the arguments of the daemon, its token, and the bytes after the line. */
export interface DaemonRequest {
	/** `serve --token <hex>`. */
	readonly line: string;
	readonly token: string;
	readonly rest: Buffer;
}

/** Read the first line of a pi-env client on `socket`. Throws when it is not `serve --token <hex>`. The socket stays paused. */
export async function daemonRequest(socket: Socket): Promise<DaemonRequest> {
	socket.pause();
	const first = await firstLine(socket);
	if (!first || !/^serve --token [0-9a-f]+$/.test(first.line)) throw new Error("Bad pi-env bridge request");
	return { line: first.line, token: first.line.split(" ")[2]!, rest: first.rest };
}

/**
 * The Unix sockets of one backend, one for each Sandbox id, in `folder`. `serve` handles each pi-env client; a failure
 * closes the client's socket.
 */
export function bridgeSockets(folder: string) {
	/**
	 * The listening server of each Sandbox id, as a promise. The map gets the promise before the first await, so two
	 * calls of `ensure` at the same time (after a restart, the round and its workspace both open the Sandbox) share one
	 * server. Otherwise the second call removes the socket file of the first and its listen fails with EADDRINUSE.
	 */
	const servers = new Map<string, Promise<Server>>();
	/** A short socket path for each Sandbox id: a Unix socket path has a small length limit. */
	const socketPath = (id: string) => join(folder, `${createHash("sha256").update(id).digest("hex").slice(0, 16)}.sock`);

	async function listen(path: string, serve: (socket: Socket) => Promise<void>): Promise<Server> {
		await mkdir(folder, { recursive: true, mode: 0o700 });
		await rm(path, { force: true });
		const server = createServer((socket) => {
			serve(socket).catch(() => socket.destroy());
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, () => resolve());
		});
		// An open socket must not keep the Instance process alive.
		server.unref();
		return server;
	}

	return {
		/** Start the socket of Sandbox `id` once, and return its path. */
		async ensure(id: string, serve: (socket: Socket) => Promise<void>): Promise<string> {
			const path = socketPath(id);
			let server = servers.get(id);
			if (!server) {
				const started = listen(path, serve);
				server = started;
				servers.set(id, started);
				// A failed start is forgotten, so the next call tries again.
				started.catch(() => {
					if (servers.get(id) === started) servers.delete(id);
				});
			}
			await server;
			return path;
		},
		close(id: string): void {
			const server = servers.get(id);
			servers.delete(id);
			server?.then(
				(s) => s.close(),
				() => undefined,
			);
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

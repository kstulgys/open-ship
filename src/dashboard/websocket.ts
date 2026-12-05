// A small WebSocket server side (RFC 6455) for the live Run view. The server only sends text frames; it answers pings
// and close frames from the client and ignores other client messages.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** Larger client frames close the connection: the live view takes no input. */
const MAX_CLIENT_FRAME = 64 * 1024;

export interface WebSocketConnection {
	send(text: string): void;
	/** Send a close frame and end the connection. */
	close(code?: number): void;
	/** Resolves when the connection is closed, from either side. */
	readonly closed: Promise<void>;
}

/** Answer an upgrade request with an HTTP error and end the socket. */
export function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
	socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Complete the WebSocket handshake; `undefined` (after a 400) when the request is not a WebSocket upgrade. */
export function acceptWebSocket(req: IncomingMessage, socket: Duplex): WebSocketConnection | undefined {
	const key = req.headers["sec-websocket-key"];
	if (typeof key !== "string" || req.headers.upgrade?.toLowerCase() !== "websocket") {
		refuseUpgrade(socket, 400, "Bad Request");
		return undefined;
	}
	const accept = createHash("sha1").update(key + GUID).digest("base64");
	socket.write(
		["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"),
	);

	let open = true;
	let resolveClosed!: () => void;
	const closed = new Promise<void>((resolve) => {
		resolveClosed = resolve;
	});
	const finish = () => {
		if (!open) return;
		open = false;
		resolveClosed();
	};
	const frame = (opcode: number, payload: Buffer) => {
		let header: Buffer;
		if (payload.length < 126) {
			header = Buffer.from([0x80 | opcode, payload.length]);
		} else if (payload.length < 65_536) {
			header = Buffer.alloc(4);
			header[0] = 0x80 | opcode;
			header[1] = 126;
			header.writeUInt16BE(payload.length, 2);
		} else {
			header = Buffer.alloc(10);
			header[0] = 0x80 | opcode;
			header[1] = 127;
			header.writeBigUInt64BE(BigInt(payload.length), 2);
		}
		socket.write(Buffer.concat([header, payload]));
	};
	const close = (code: number) => {
		if (!open) return;
		const payload = Buffer.alloc(2);
		payload.writeUInt16BE(code, 0);
		frame(0x8, payload);
		socket.end();
		finish();
	};

	let buffer = Buffer.alloc(0);
	socket.on("data", (chunk: Buffer) => {
		buffer = Buffer.concat([buffer, chunk]);
		while (open && buffer.length >= 2) {
			const opcode = buffer[0]! & 0x0f;
			const masked = (buffer[1]! & 0x80) !== 0;
			let length = buffer[1]! & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (buffer.length < 4) return;
				length = buffer.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (buffer.length < 10) return;
				length = Number(buffer.readBigUInt64BE(2));
				offset = 10;
			}
			if (length > MAX_CLIENT_FRAME) {
				close(1009);
				return;
			}
			const total = offset + (masked ? 4 : 0) + length;
			if (buffer.length < total) return;
			const payload = Buffer.from(buffer.subarray(offset + (masked ? 4 : 0), total));
			if (masked) {
				const mask = buffer.subarray(offset, offset + 4);
				for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
			}
			buffer = buffer.subarray(total);
			if (opcode === 0x8) close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
			else if (opcode === 0x9) frame(0xa, payload);
		}
	});
	socket.on("close", finish);
	socket.on("error", finish);

	return {
		send(text) {
			if (open) frame(0x1, Buffer.from(text, "utf8"));
		},
		close: (code = 1000) => close(code),
		closed,
	};
}

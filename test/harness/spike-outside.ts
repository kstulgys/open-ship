// The world outside the saga spike (ticket 19), in the test process: a fake Forge that counts the comments it gets, and
// a fake model that answers each request with one word, or holds one request with no answer, as a model call that a
// stop cuts off.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export const ANSWER = "forty-two";

export class SpikeOutside {
	/** Each comment that the Forge got. */
	readonly comments: { run: string; body: string }[] = [];
	/** How many model requests arrived, and how many got an answer. */
	modelRequests = 0;
	modelAnswers = 0;
	#held: (() => void) | undefined;
	readonly #server = createServer((req, res) => {
		readJson(req).then((body) => {
			if (req.url === "/forge/comments") {
				this.comments.push({ run: String(body.run), body: String(body.body) });
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: this.comments.length }));
				return;
			}
			if (req.url === "/model") {
				this.modelRequests++;
				if (this.#held) {
					// The request stays open with no answer.
					const reached = this.#held;
					this.#held = undefined;
					reached();
					return;
				}
				this.modelAnswers++;
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: ANSWER }));
				return;
			}
			res.writeHead(404).end();
		});
	});

	/** The next model request gets no answer. `reached` resolves when it arrives. */
	hold(): { reached: Promise<void> } {
		return { reached: new Promise<void>((resolve) => (this.#held = resolve)) };
	}

	/** The comments of one saga run. */
	commentsOf(run: string): { run: string; body: string }[] {
		return this.comments.filter((c) => c.run === run);
	}

	async start(): Promise<string> {
		await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
		return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/`;
	}

	async close(): Promise<void> {
		await new Promise<void>((resolve) => {
			this.#server.close(() => resolve());
			this.#server.closeAllConnections();
		});
	}
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	const text = Buffer.concat(chunks).toString("utf8");
	return text === "" ? {} : JSON.parse(text);
}

import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
	readonly path: string;
	readonly authorization: string | undefined;
	readonly body: Record<string, unknown>;
}

/**
 * A stand-in for an OpenAI-compatible model server (Ollama, vLLM). Each request answers with the next scripted tool
 * call, streamed as chat completion chunks.
 */
export class OpenAICompatibleServer {
	readonly requests: RecordedRequest[] = [];
	readonly #toolCalls: { name: string; arguments: unknown }[] = [];
	#held: (() => void) | undefined;
	/** How many requests answer before the held one. */
	#holdAfter = 0;
	readonly #server = createServer((req, res) => {
		readJson(req).then((body) => {
			this.requests.push({ path: req.url ?? "", authorization: req.headers.authorization, body });
			if (this.#held && this.#holdAfter > 0) this.#holdAfter--;
			else if (this.#held) {
				// The request stays open with no answer, as a model call that a restart cuts off.
				const reached = this.#held;
				this.#held = undefined;
				reached();
				return;
			}
			const call = this.#toolCalls.shift();
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
			const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 0, model: body.model };
			if (call) {
				chunk({
					...base,
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								tool_calls: [
									{
										index: 0,
										id: "call_1",
										type: "function",
										function: { name: call.name, arguments: JSON.stringify(call.arguments) },
									},
								],
							},
							finish_reason: null,
						},
					],
				});
				chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
			} else {
				chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Nothing to say." }, finish_reason: null }] });
				chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			}
			chunk({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
			res.end("data: [DONE]\n\n");
		});
	});

	/** The next request after `after` more requests gets no answer. `reached` resolves when it arrives. */
	hold(after = 0): { reached: Promise<void> } {
		this.#holdAfter = after;
		return { reached: new Promise<void>((resolve) => (this.#held = resolve)) };
	}

	/** Drop the tool calls that no request took yet. */
	clearReplies(): void {
		this.#toolCalls.length = 0;
	}

	/** The next request answers with a call of this tool. */
	replyWithToolCall(name: string, args: unknown): void {
		this.#toolCalls.push({ name, arguments: args });
	}

	/** Start the server on `host`; a container on Docker reaches it only on an address other than 127.0.0.1. */
	async start(host = "127.0.0.1"): Promise<string> {
		await new Promise<void>((resolve) => this.#server.listen(0, host, resolve));
		return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/v1`;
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
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}


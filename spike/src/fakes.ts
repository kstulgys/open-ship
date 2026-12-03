// Fake model provider (Anthropic Messages API) and fake Forge for the spike.
// Every request is appended to a JSON-lines log, so a check can read it after a node restarts.
import { appendFileSync, readFileSync, existsSync, writeFileSync } from "node:fs";

const PORT = Number(process.env.FAKES_PORT ?? 7700);
const LOG = process.env.FAKES_LOG ?? `${process.env.HOME}/spike-fakes.jsonl`;
if (process.argv.includes("--reset")) writeFileSync(LOG, "");

/** Credential labels by the secret each request carries. Fake values only. */
const CREDENTIALS: Record<string, string> = {
	"sk-ant-oat01-fake-alice": "personal:alice (oauth)",
	"sk-ant-api03-fake-instance": "instance (api key)",
};

/** What the fake does: refuse a credential with 402, or hold the answer to a tool result for a while. */
const control = { refuse402: [] as string[], holdAfterToolMs: 0 };

const log = (entry: Record<string, unknown>) => appendFileSync(LOG, JSON.stringify({ at: Date.now(), ...entry }) + "\n");
const read = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

const sse = (events: [string, unknown][]) =>
	new Response(events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});

function answer(body: any) {
	const messages: any[] = body.messages ?? [];
	const last = messages.at(-1);
	const afterTool = Array.isArray(last?.content) && last.content.some((c: any) => c.type === "tool_result");
	const start = ["message_start", { type: "message_start", message: { id: "msg_fake", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }] as [string, unknown];
	if (afterTool) {
		return [start,
			["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
			["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Review done: 1 Finding." } }],
			["content_block_stop", { type: "content_block_stop", index: 0 }],
			["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }],
			["message_stop", { type: "message_stop" }]] as [string, unknown][];
	}
	const tool = (body.tools ?? []).find((t: any) => /post_?finding/i.test(t.name));
	const input = JSON.stringify({ path: "src/sum.ts", line: 3, body: "Off by one: the loop skips the last item." });
	return [start,
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${Date.now()}`, name: tool?.name ?? "post_finding", input: {} } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: input } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }],
		["message_stop", { type: "message_stop" }]] as [string, unknown][];
}

Bun.serve({
	port: PORT,
	hostname: "0.0.0.0",
	idleTimeout: 120,
	async fetch(req) {
		const url = new URL(req.url);
		if (url.pathname === "/control" && req.method === "POST") {
			Object.assign(control, await req.json());
			return Response.json(control);
		}
		if (url.pathname === "/log") return Response.json(read());
		if (url.pathname === "/note" && req.method === "POST") {
			log({ kind: "note", note: await req.json() });
			return Response.json({ ok: true });
		}
		if (url.pathname === "/forge/findings" && req.method === "POST") {
			const finding = await req.json();
			const seen = read().some((e) => e.kind === "finding" && e.finding.key === finding.key);
			log({ kind: "finding", duplicate: seen, finding });
			return Response.json({ url: `https://forge.test/pr/1#${finding.key}` });
		}
		if (url.pathname.endsWith("/messages") && req.method === "POST") {
			const body: any = await req.json();
			const secret = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "") || req.headers.get("x-api-key") || "";
			const credential = CREDENTIALS[secret] ?? "unknown";
			const last = body.messages?.at(-1);
			const afterTool = Array.isArray(last?.content) && last.content.some((c: any) => c.type === "tool_result");
			const first = body.messages?.find((m: any) => m.role === "user");
			const firstText = typeof first?.content === "string" ? first.content : (first?.content ?? []).map((c: any) => c.text ?? "").join("");
			log({ kind: "model-call", credential, afterTool, oauthBeta: (req.headers.get("anthropic-beta") ?? "").includes("oauth"), run: firstText.match(/\[run (\S+)\]/)?.[1] });
			if (control.refuse402.includes(credential)) {
				return Response.json({ type: "error", error: { type: "billing_error", message: "Your credit balance is too low." } }, { status: 402 });
			}
			if (afterTool && control.holdAfterToolMs > 0) await Bun.sleep(control.holdAfterToolMs);
			return sse(answer(body));
		}
		return new Response("not found", { status: 404 });
	},
});
console.log(`fakes on :${PORT}, log ${LOG}`);

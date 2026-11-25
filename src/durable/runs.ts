// Read-only views of Runs for the dashboard: the list of Runs, and a live view of one Run fed by pi-durable watches.
// Nothing here writes to storage.
import type { Context } from "@earendil-works/chord/context";
import {
	defineDoc,
	type ConversationId,
	type ConversationView,
	type Harness,
	type TaskGraph,
	type TaskGraphNode,
	type TaskId,
	type TaskRecord,
} from "@earendil-works/pi-durable";
import type { PaidBy } from "../models/models.ts";
import type { SpendAgent } from "../spend/spend.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The subagent key of a conversation, so the live view can name it ("lens/general", "verify/0"). */
export const SubagentKeyDoc = defineDoc<{ key: string | null }>({
	kind: "openship.subagent-key",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ key: null }),
	checkpointWhen: () => true,
});

export type RunStatus = "running" | "waiting" | "completed" | "stopped" | "failed";

export interface RunSummary {
	readonly name: string;
	/** The workflow name, such as `openship.review`. */
	readonly workflow: string;
	/** The Agent the Run spends for; `undefined` for a Run that makes no model calls. */
	readonly agent: SpendAgent | undefined;
	/** `owner/name`. */
	readonly repo: string | undefined;
	readonly pullRequest: number | undefined;
	readonly headSha: string | undefined;
	readonly status: RunStatus;
	/** Milliseconds since the epoch. */
	readonly startedAt: number | undefined;
	readonly endedAt: number | undefined;
	/** What pays for the model calls; `undefined` for a Run that makes no model calls. */
	readonly paidBy: PaidBy | undefined;
}

export interface RunMessage {
	readonly role: "user" | "assistant" | "tool";
	readonly text: string;
	/** The tool of a tool result, or the tools an assistant message calls. */
	readonly tools?: readonly string[];
	readonly isError?: boolean;
}

/** One subagent conversation of a Run (a Lens, the verifier, a Steward round). */
export interface RunAgentView {
	readonly id: number;
	readonly key: string | undefined;
	readonly model: string | undefined;
	/** The model or a tool works now. */
	readonly busy: boolean;
	readonly messages: readonly RunMessage[];
	/** The partial answer that the model streams now. */
	readonly streaming: string | undefined;
	/** The tool calls of the current round. */
	readonly tools: readonly { readonly name: string; readonly status: string; readonly output?: string }[];
	/** Why the last model run ended without an answer. */
	readonly failure: string | undefined;
}

export interface RunView {
	readonly run: RunSummary;
	readonly agents: readonly RunAgentView[];
}

export interface RunWatch {
	stop(): Promise<void>;
	/** Resolves when the storage closes, as at an Instance stop. */
	readonly closed: Promise<void>;
}

interface WorkflowInfo {
	readonly name: string;
	readonly spend?: { account(input: any): { agent: SpendAgent; repo: string; pullRequest?: number } };
}

type Task = TaskRecord<Json, Json, Json>;

const TEXT_LIMIT = 8_000;

export function createRunReader(harness: Harness, workflows: readonly WorkflowInfo[], ctx: Context) {
	const byName = new Map(workflows.map((w) => [w.name, w] as const));

	async function scanRuns(): Promise<{ workflow: WorkflowInfo; task: Task }[]> {
		return harness.commit(async (tx) => {
			const found: { workflow: WorkflowInfo; task: Task }[] = [];
			for (const workflow of workflows) {
				let cursor: Parameters<typeof tx.scanTasks>[2];
				do {
					const page = await tx.scanTasks({ kind: workflow.name, order: "descending" }, 200, cursor);
					for (const task of page.items) found.push({ workflow, task: task as Task });
					cursor = page.next;
				} while (cursor !== undefined);
			}
			return found;
		}, ctx);
	}

	async function ownedConversations(taskId: TaskId): Promise<ConversationId[]> {
		return harness.commit(async (tx) => {
			const ids: ConversationId[] = [];
			let cursor: Parameters<typeof tx.scanConversations>[2];
			do {
				const page = await tx.scanConversations({ ownerTaskId: taskId }, 200, cursor);
				for (const conversation of page.items) ids.push(conversation.id);
				cursor = page.next;
			} while (cursor !== undefined);
			return ids;
		}, ctx);
	}

	return {
		/** Every Run, newest first. */
		async listRuns(): Promise<RunSummary[]> {
			const runs = await scanRuns();
			runs.sort((a, b) => Number(b.task.id) - Number(a.task.id));
			return runs.map(({ workflow, task }) => summarize(workflow, task));
		},

		/** Watch one Run: `listener` gets the current view at once, then each change. `undefined` for an unknown Run. */
		async watchRun(name: string, listener: (view: RunView) => void): Promise<RunWatch | undefined> {
			const found = (await scanRuns()).find((r) => runNameOf(r.task) === name);
			if (!found) return undefined;
			const taskId = found.task.id;
			const workflow = byName.get(found.task.kind) ?? found.workflow;
			let summary = summarize(workflow, found.task);
			const agents = new Map<number, { key: string | undefined; value: ConversationView; stop(): Promise<unknown> }>();
			let stopped = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let last = "";

			const emit = () => {
				if (stopped) return;
				const view: RunView = {
					run: summary,
					agents: [...agents].sort(([a], [b]) => a - b).map(([id, a]) => agentView(id, a.key, a.value)),
				};
				const text = JSON.stringify(view);
				if (text === last) return;
				last = text;
				listener(view);
			};
			const schedule = () => {
				if (timer !== undefined || stopped) return;
				timer = setTimeout(() => {
					timer = undefined;
					emit();
				}, 20);
			};
			const attach = async (ids: readonly ConversationId[]) => {
				for (const id of ids) {
					if (stopped || agents.has(Number(id))) continue;
					const conversation = await harness.conversation(id, ctx);
					if (!conversation) continue;
					const watch = await conversation.watch(ctx, { min: 100 });
					const key = (await harness.snapshot(SubagentKeyDoc, id, ctx))?.key ?? undefined;
					const entry = { key, value: watch.value, stop: () => watch.stop() };
					agents.set(Number(id), entry);
					watch.start(async (call) => {
						if (call.kind !== "value") return;
						entry.value = call.value;
						schedule();
					});
				}
			};
			const follow = async (graph: TaskGraph) => {
				const node = graph.tasks[String(taskId)];
				if (node) {
					summary = { ...summary, status: liveStatus(node) };
					await attach(node.conversations);
					return;
				}
				const task = await harness.getTask(taskId, ctx);
				if (task) summary = summarize(workflow, task as Task);
				await attach(await ownedConversations(taskId));
			};

			const graph = await harness.watchTaskGraph(ctx);
			await follow(graph.value);
			graph.start(async (call) => {
				if (call.kind !== "value" || stopped) return;
				await follow(call.value);
				schedule();
			});
			emit();
			return {
				closed: graph.closed.then(() => undefined),
				async stop() {
					stopped = true;
					if (timer !== undefined) clearTimeout(timer);
					await graph.stop();
					await Promise.all([...agents.values()].map((a) => a.stop()));
				},
			};
		},
	};
}

function runNameOf(task: Task): string | undefined {
	const input = task.input as { runName?: unknown } | null;
	return typeof input?.runName === "string" ? input.runName : undefined;
}

function summarize(workflow: WorkflowInfo, task: Task): RunSummary {
	const input = ((task.input as { input?: Json } | null)?.input ?? {}) as Record<string, Json>;
	let account: { agent: SpendAgent; repo: string; pullRequest?: number } | undefined;
	try {
		account = workflow.spend?.account(input);
	} catch {
		account = undefined;
	}
	const owner = input.owner;
	const repoName = input.repo;
	return {
		name: runNameOf(task) ?? `task-${task.id}`,
		workflow: workflow.name,
		agent: account?.agent,
		repo: account?.repo ?? (typeof owner === "string" && typeof repoName === "string" ? `${owner}/${repoName}` : undefined),
		pullRequest: account?.pullRequest ?? (typeof input.number === "number" ? input.number : undefined),
		headSha: typeof input.headSha === "string" ? input.headSha : undefined,
		status: storedStatus(task),
		startedAt: task.startedAt,
		endedAt: task.endedAt,
		// A Run that started before the Payer existed has no `paidBy`: the Instance paid.
		paidBy: account === undefined ? undefined : ((task.input as { paidBy?: PaidBy } | null)?.paidBy ?? { type: "instance" }),
	};
}

function storedStatus(task: Task): RunStatus {
	const state = task.state;
	if (state.status === "terminal" || state.status === "completing") {
		const outcome = state.outcome.status as string;
		return outcome === "completed" ? "completed" : outcome === "aborted" ? "stopped" : "failed";
	}
	return state.status === "waiting" || state.status === "sleeping" ? "waiting" : "running";
}

function liveStatus(node: TaskGraphNode): RunStatus {
	const state = node.state;
	if (state.status === "completing") return state.outcome === "completed" ? "completed" : state.outcome === "aborted" ? "stopped" : "failed";
	return state.status === "waiting" || state.status === "sleeping" ? "waiting" : "running";
}

function agentView(id: number, key: string | undefined, view: ConversationView): RunAgentView {
	const live = view.docs["pi.live"] as any;
	const agent = view.docs["pi.agent"] as any;
	const messages: RunMessage[] = [];
	for (const entry of view.entries) for (const message of entry.model ?? []) {
		const m = messageView(message);
		if (m) messages.push(m);
	}
	const partial = live?.generation?.message;
	const streaming = partial ? textOf(partial.content) : undefined;
	const model = agent?.model ? `${agent.model.provider}/${agent.model.modelId}` : undefined;
	return {
		id,
		key,
		model,
		busy: live?.run !== undefined,
		messages,
		streaming: streaming ? clip(streaming) : undefined,
		tools: (live?.tools ?? []).map((t: any) => ({
			name: String(t.name),
			status: String(t.status),
			...(typeof t.output === "string" && t.output !== "" && { output: clip(t.output) }),
		})),
		failure: live?.runFailure ? [live.runFailure.reason, live.runFailure.detail].filter(Boolean).join(": ") : undefined,
	};
}

function messageView(message: any): RunMessage | undefined {
	if (message.role === "user") return { role: "user", text: clip(textOf(message.content)) };
	if (message.role === "assistant") {
		const calls = Array.isArray(message.content) ? message.content.filter((c: any) => c.type === "toolCall") : [];
		const text = [textOf(message.content), ...calls.map((c: any) => `${c.name}(${JSON.stringify(c.arguments ?? {})})`)]
			.filter(Boolean)
			.join("\n");
		return { role: "assistant", text: clip(text), ...(calls.length > 0 && { tools: calls.map((c: any) => String(c.name)) }) };
	}
	if (message.role === "toolResult") {
		return { role: "tool", text: clip(textOf(message.content)), tools: [String(message.toolName)], isError: Boolean(message.isError) };
	}
	return undefined;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((c: any) => c?.type === "text" && typeof c.text === "string")
		.map((c: any) => c.text as string)
		.join("");
}

function clip(text: string): string {
	return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}\n[${text.length - TEXT_LIMIT} more characters]` : text;
}

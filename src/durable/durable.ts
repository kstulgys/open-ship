// The Durable runtime module wraps pi-durable over one SQLite file. No other module imports pi-durable: its API
// changes between minor versions, so every use of it stays here.
//
// A Run is one pi-durable conversation with one workflow task. A workflow is a list of named steps; each step runs
// again from its start after a restart, so a step must make its side effects idempotent (Forge writes look for what
// an earlier attempt wrote before they write).
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	configure,
	createRegistry,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineTask,
	defineTool,
	Harness,
	type ConversationId,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ModelRoleName } from "../instance-config/instance-config.ts";
import type { InstanceModels } from "../models/models.ts";
import type { ExecTarget } from "../sandbox/sandbox.ts";
import { CHECKOUT_TOOLS, checkoutEnv } from "./checkout-tools.ts";
import { CODING_TOOLS, type HostTool, SANDBOX_TOOLS, WorkspaceDoc, workspaceEnvs } from "./workspace.ts";

export { defineHostTool, type HostTool, type HostToolCall } from "./workspace.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const ctx: Context = BACKGROUND_CONTEXT;

// ---------------------------------------------------------------------------------------------------------------
// Agent outputs: a model ends its work by calling an output tool, which stores the structured value.

const AgentOutputDoc = defineDoc<{ value: Json }>({
	kind: "openship.agent-output",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ value: null }),
	checkpointWhen: () => true,
});

export interface AgentOutput<T> {
	readonly name: string;
	readonly tool: ToolRegistration;
	/** Type marker only. */
	readonly sample?: T;
}

type ToolParameters = Parameters<typeof defineTool>[0]["parameters"];

/** Define the tool a subagent calls to hand back its result. Register it with `openDurableRuntime`. */
export function defineAgentOutput<T extends Json>(spec: {
	readonly name: string;
	readonly description: string;
	readonly parameters: ToolParameters;
}): AgentOutput<T> {
	const tool = defineTool({
		name: spec.name,
		description: spec.description,
		parameters: spec.parameters,
		replay: "safe",
		async execute(args, api, c) {
			await api.commit(async (tx) => {
				(await tx.doc(AgentOutputDoc, api.conversationId)).value = args as Json;
			}, c);
			return { output: [{ type: "text", text: "Recorded." }], control: { terminate: true } };
		},
	});
	return { name: spec.name, tool: tool as ToolRegistration };
}

// ---------------------------------------------------------------------------------------------------------------
// Workflows

export type StepResult<S> = { readonly next: string; readonly state: S } | { readonly done: true };

export interface AgentRequest<T> {
	readonly role: ModelRoleName;
	readonly instructions: string;
	readonly prompt: string;
	readonly output: AgentOutput<T>;
	readonly maxTurns?: number;
	/**
	 * A folder that the agent may read with read, grep, find and ls tools, confined to the folder. It gets no shell and
	 * no write tool. Without it (and without `workspace`), the agent has only its output tool.
	 */
	readonly checkout?: string;
	/**
	 * Give the model the coding tools (read, write, edit, bash) in this Sandbox. `scope` is the data that host tools
	 * of this conversation read and update.
	 */
	readonly workspace?: { readonly sandboxId: string; readonly scope: Json };
	/** Host tools the model may call besides `output`. Register each one with `openDurableRuntime`. */
	readonly tools?: readonly HostTool[];
}

export interface RunContext {
	readonly runName: string;
	/**
	 * Run a model as a subagent of this Run until it calls `output`, and return the value; `undefined` when it ended
	 * without one. After a restart the same key finds the same subagent and its earlier result.
	 */
	agent<T>(key: string, request: AgentRequest<T>): Promise<T | undefined>;
	/** Drop the connection to a Sandbox that this Run is about to remove. */
	releaseWorkspace(sandboxId: string): void;
}

export type Step<I, S> = (input: I, state: S, run: RunContext) => Promise<StepResult<S>>;

export interface Workflow<I extends Json, S extends Json> {
	readonly name: string;
	readonly version: number;
	readonly start: string;
	initial(input: I): S;
	readonly steps: Readonly<Record<string, Step<I, S>>>;
}

export function defineWorkflow<I extends Json, S extends Json>(workflow: Workflow<I, S>): Workflow<I, S> {
	if (!(workflow.start in workflow.steps)) throw new Error(`Workflow ${workflow.name} has no step ${workflow.start}`);
	return workflow;
}

// ---------------------------------------------------------------------------------------------------------------
// Session documents

/** Run name to its conversation. */
const RunIndex = defineDocFamily<{ conversationId: number | null }, null>({
	kind: "openship.run",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ conversationId: null }),
	checkpointWhen: () => true,
});

/** Request IDs (webhook delivery IDs) already handled. */
const Requests = defineDocFamily<{ handled: boolean }, null>({
	kind: "openship.request",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ handled: false }),
	checkpointWhen: () => true,
});

/** Subagent conversations of a task, by key. */
const SubagentIndex = defineDocFamily<{ conversationId: number | null }, null>({
	kind: "openship.subagent",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ conversationId: null }),
	checkpointWhen: () => true,
});

// ---------------------------------------------------------------------------------------------------------------
// Runtime

export type StartRunResult = "started" | "duplicate-request" | "run-exists";

export interface DurableRuntime {
	/**
	 * Start a Run of `workflow` unless `requestId` was handled before or a Run named `name` exists. Both checks and the
	 * start are one commit, so a request starts at most one Run.
	 */
	startRun<I extends Json, S extends Json>(
		workflow: Workflow<I, S>,
		run: { readonly name: string; readonly requestId: string; readonly input: I },
	): Promise<StartRunResult>;
	/** Mark `requestId` handled. True the first time, false when it was handled before. */
	claimRequest(requestId: string): Promise<boolean>;
	close(): Promise<void>;
}

export interface OpenDurableOptions {
	readonly dataDir: string;
	readonly models: InstanceModels;
	readonly workflows: readonly Workflow<any, any>[];
	readonly outputs: readonly AgentOutput<unknown>[];
	/** Host tools that agents may get through `AgentRequest.tools`. */
	readonly tools?: readonly HostTool[];
	/** Finds the Sandbox of a workspace; without it, no agent can have a workspace. */
	readonly workspaces?: (sandboxId: string) => Promise<ExecTarget | undefined>;
	readonly onError?: (error: unknown) => void;
}

type TaskInput = { runName: string; input: Json };
type TaskState = { phase: string; state: Json };

export async function openDurableRuntime(options: OpenDurableOptions): Promise<DurableRuntime> {
	const { models } = options;
	const workspaces = workspaceEnvs(options.workspaces ?? (async () => undefined));
	const tasks = new Map(options.workflows.map((w) => [w.name, workflowTask(w, models, workspaces)] as const));
	const registry = createRegistry();
	registry.install(
		defineExtension({
			name: "open-ship",
			tools: [
				...options.outputs.map((o) => o.tool),
				...CHECKOUT_TOOLS,
				...(options.tools ?? []).map((t) => t.tool),
				...SANDBOX_TOOLS,
			],
			tasks: [...tasks.values()],
		}),
	);
	await mkdir(options.dataDir, { recursive: true });
	const storage = await openNodeSqliteStorage(join(options.dataDir, "state.sqlite"));
	const harness = await Harness.open(
		storage,
		{
			models: () => models.collection,
			registry,
			identity: { attribution: null },
			// An agent with a checkout sees that folder and nothing else; an agent with a workspace works in its Sandbox.
			env: async (target, c) => (target.cwd ? checkoutEnv(target.cwd) : workspaces.env(target, c)),
			onReport: (report) => options.onError?.(report),
		},
		ctx,
	);
	harness.resume();

	return {
		async startRun(workflow, run) {
			const task = tasks.get(workflow.name);
			if (!task) throw new Error(`Workflow ${workflow.name} is not registered`);
			return harness.commit(async (tx): Promise<StartRunResult> => {
				const request = await tx.doc(Requests, run.requestId, null);
				if (request.handled) return "duplicate-request";
				request.handled = true;
				const index = await tx.doc(RunIndex, run.name, null);
				if (index.conversationId !== null) return "run-exists";
				const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
				index.conversationId = conversation.id;
				await tx.createTask(task, { runName: run.name, input: run.input }, {
					ownership: { kind: "conversation" },
					conversationId: conversation.id,
				});
				return "started";
			}, ctx);
		},
		claimRequest(requestId) {
			return harness.commit(async (tx) => {
				const request = await tx.doc(Requests, requestId, null);
				if (request.handled) return false;
				request.handled = true;
				return true;
			}, ctx);
		},
		async close() {
			await harness.close(ctx);
			workspaces.closeAll();
		},
	};
}

type Workspaces = ReturnType<typeof workspaceEnvs>;

function workflowTask(workflow: Workflow<Json, Json>, models: InstanceModels, workspaces: Workspaces) {
	const phases: Record<string, (task: any, runtime: any, context: Context) => Promise<void>> = {};
	for (const [name, step] of Object.entries(workflow.steps)) {
		phases[name] = async (task, rt, c) => {
			const input = task.input as TaskInput;
			const checkpoint = task.state.checkpoint as TaskState;
			const result = await step(input.input, checkpoint.state, runContext(input.runName, rt, c, models, workspaces));
			await rt.commit(
				() =>
					"done" in result
						? { status: "terminal", outcome: { status: "completed", result: null } }
						: { status: "running", checkpoint: { phase: result.next, state: result.state } },
				c,
			);
		};
	}
	return defineTask<TaskInput, TaskState, null>({
		name: workflow.name,
		version: workflow.version,
		initial: (input) => ({ phase: workflow.start, state: workflow.initial(input.input) }),
		phases: phases as never,
		abort: (_task, rt, c) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), c),
	});
}

function runContext(runName: string, rt: any, c: Context, models: InstanceModels, workspaces: Workspaces): RunContext {
	return {
		runName,
		releaseWorkspace: (sandboxId) => workspaces.release(sandboxId),
		async agent<T>(key: string, request: AgentRequest<T>): Promise<T | undefined> {
			const model = models.role(request.role);
			let childId: ConversationId | undefined;
			await rt.commit(async (tx: any) => {
				const index = await tx.doc(SubagentIndex, `${rt.taskId}/${key}`, null);
				if (index.conversationId === null) {
					const child = await tx.createConversation({ ownership: { kind: "task", taskId: rt.taskId } });
					await configure(tx, child.id, {
						model: { provider: model.provider, modelId: model.modelId },
						...(model.thinking !== undefined && { thinkingLevel: model.thinking }),
						instructions: request.instructions,
						tools: [
							...(request.checkout ? CHECKOUT_TOOLS : []),
							request.output.tool,
							...(request.workspace ? CODING_TOOLS : []),
							...(request.tools ?? []).map((t) => t.tool),
						],
						...(request.checkout !== undefined && { cwd: request.checkout }),
						maxTurns: request.maxTurns ?? 20,
					});
					if (request.workspace) {
						const workspace = await tx.doc(WorkspaceDoc, child.id);
						workspace.sandboxId = request.workspace.sandboxId;
						workspace.scope = request.workspace.scope;
					}
					index.conversationId = child.id;
				}
				childId = index.conversationId as ConversationId;
				return undefined;
			}, c);
			const child = await rt.conversation(childId, c);
			const submission = await child.submit({ type: "input", content: request.prompt, requestId: `agent:${key}` }, c);
			await submission.wait(c);
			const output = await rt.snapshot(AgentOutputDoc, childId, c);
			return (output?.value ?? undefined) as T | undefined;
		},
	};
}

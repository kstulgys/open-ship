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
	UsageDoc,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ModelRoleName } from "../instance-config/instance-config.ts";
import type { InstanceModels } from "../models/models.ts";
import type { ExecTarget } from "../sandbox/sandbox.ts";
import type { SpendAccount, SpendEntry, SpendStop } from "../spend/spend.ts";
import { CHECKOUT_TOOLS, checkoutEnv } from "./checkout-tools.ts";
import { createRunReader, type RunSummary, type RunView, type RunWatch, SubagentKeyDoc } from "./runs.ts";
import { CODING_TOOLS, type HostTool, SANDBOX_TOOLS, WorkspaceDoc, workspaceEnvs } from "./workspace.ts";

export { defineHostTool, type HostTool, type HostToolCall } from "./workspace.ts";
export type { RunAgentView, RunMessage, RunStatus, RunSummary, RunView, RunWatch } from "./runs.ts";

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
	/** Read and write records shared with `DurableRuntime.readRecord` and `writeRecord`. */
	readRecord(key: string): Promise<Json>;
	writeRecord(key: string, value: Json): Promise<void>;
}

export type Step<I, S> = (input: I, state: S, run: RunContext) => Promise<StepResult<S>>;

export interface Workflow<I extends Json, S extends Json> {
	readonly name: string;
	readonly version: number;
	readonly start: string;
	initial(input: I): S;
	readonly steps: Readonly<Record<string, Step<I, S>>>;
	/** The Agent, Repo and pull request that the model calls of this workflow spend on. */
	readonly spend?: WorkflowSpend<I, S>;
}

/**
 * Before each step that is not `free`, the Durable runtime asks whether the Run may continue. At a Spend limit it runs
 * `stop` instead of the step, and the Run ends. `stop` may run again after a restart, so its writes must be idempotent.
 */
export interface WorkflowSpend<I, S> {
	account(input: I): SpendAccount;
	/** Steps that make no model call, so a Spend limit does not stop them. */
	readonly free?: readonly string[];
	/** Clean up and tell the pull request why the Run stopped. `message` names the Spend limit. */
	stop(input: I, state: S, run: RunContext, message: string): Promise<void>;
}

/** Where the Durable runtime reports the Spend of each subagent, and asks whether a Run may continue. */
export interface DurableSpend {
	record(entry: SpendEntry): void | Promise<void>;
	check(account: SpendAccount): Promise<SpendStop | undefined>;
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

/** Later Runs of one name, started with `again: "when-idle"`. Run 2 is named `<name>/2`, and so on. */
const RunSeries = defineDocFamily<{ count: number; latest: number | null }, null>({
	kind: "openship.run-series",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ count: 1, latest: null }),
	checkpointWhen: () => true,
});

/** Small named values that outlive one Run, such as a pull request's Review subscription. */
const Records = defineDocFamily<{ value: Json }, null>({
	kind: "openship.record",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ value: null }),
	checkpointWhen: () => true,
});

// ---------------------------------------------------------------------------------------------------------------
// Runtime

/** `run-active`: a Run of this name is still running (only with `again: "when-idle"`). */
export type StartRunResult = "started" | "duplicate-request" | "run-exists" | "run-active";

export interface DurableRuntime {
	/**
	 * Start a Run of `workflow` unless `requestId` was handled before or a Run named `name` exists. Both checks and the
	 * start are one commit, so a request starts at most one Run.
	 */
	startRun<I extends Json, S extends Json>(
		workflow: Workflow<I, S>,
		run: {
			readonly name: string;
			readonly requestId: string;
			readonly input: I;
			/**
			 * `never` (default): a Run named `name` that exists blocks the start. `when-idle`: when every earlier Run of
			 * the name has ended, start another one, named `<name>/2` and so on; while one runs, start nothing.
			 */
			readonly again?: "never" | "when-idle";
		},
	): Promise<StartRunResult>;
	/** Mark `requestId` handled. True the first time, false when it was handled before. */
	claimRequest(requestId: string): Promise<boolean>;
	/** The value of a record, or `null` when it was never written. */
	readRecord(key: string): Promise<Json>;
	writeRecord(key: string, value: Json): Promise<void>;
	/** Every Run, newest first. Reads only. */
	listRuns(): Promise<RunSummary[]>;
	/** Watch a Run: `listener` gets the current view at once, then each change. `undefined` for an unknown Run. */
	watchRun(name: string, listener: (view: RunView) => void): Promise<RunWatch | undefined>;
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
	/** Without it, no Spend is recorded. */
	readonly spend?: DurableSpend;
}

type TaskInput = { runName: string; input: Json };
type TaskState = { phase: string; state: Json };

export async function openDurableRuntime(options: OpenDurableOptions): Promise<DurableRuntime> {
	const { models } = options;
	const workspaces = workspaceEnvs(options.workspaces ?? (async () => undefined));
	const tasks = new Map(
		options.workflows.map((w) => [w.name, workflowTask(w, models, workspaces, options.spend)] as const),
	);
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
	const runs = createRunReader(harness, options.workflows, ctx);

	return {
		async startRun(workflow, run) {
			const task = tasks.get(workflow.name);
			if (!task) throw new Error(`Workflow ${workflow.name} is not registered`);
			return harness.commit(async (tx): Promise<StartRunResult> => {
				const request = await tx.doc(Requests, run.requestId, null);
				if (request.handled) return "duplicate-request";
				request.handled = true;
				let name = run.name;
				let index = await tx.doc(RunIndex, run.name, null);
				let series: { count: number; latest: number | null } | undefined;
				if (index.conversationId !== null) {
					if (run.again !== "when-idle") return "run-exists";
					series = await tx.doc(RunSeries, run.name, null);
					const latest = (series.latest ?? index.conversationId) as ConversationId;
					const tasks = await tx.scanTasks({ conversationId: latest }, 10);
					if (tasks.items.some((t) => t.state.status !== "terminal" && t.state.status !== "completing")) {
						return "run-active";
					}
					series.count += 1;
					name = `${run.name}/${series.count}`;
					index = await tx.doc(RunIndex, name, null);
				}
				const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
				index.conversationId = conversation.id;
				if (series) series.latest = conversation.id;
				await tx.createTask(task, { runName: name, input: run.input }, {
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
		async readRecord(key) {
			return harness.commit(async (tx) => copyJson((await tx.doc(Records, key, null)).value), ctx);
		},
		async writeRecord(key, value) {
			await harness.commit(async (tx) => {
				(await tx.doc(Records, key, null)).value = value;
			}, ctx);
		},
		listRuns: () => runs.listRuns(),
		watchRun: (name, listener) => runs.watchRun(name, listener),
		async close() {
			await harness.close(ctx);
			workspaces.closeAll();
		},
	};
}

type Workspaces = ReturnType<typeof workspaceEnvs>;

function workflowTask(
	workflow: Workflow<Json, Json>,
	models: InstanceModels,
	workspaces: Workspaces,
	spend: DurableSpend | undefined,
) {
	const phases: Record<string, (task: any, runtime: any, context: Context) => Promise<void>> = {};
	for (const [name, step] of Object.entries(workflow.steps)) {
		phases[name] = async (task, rt, c) => {
			const input = task.input as TaskInput;
			const checkpoint = task.state.checkpoint as TaskState;
			const account = workflow.spend?.account(input.input);
			const run = runContext(input.runName, rt, c, models, workspaces, spend && account && { ...spend, account });
			const stop =
				spend && account && workflow.spend && !workflow.spend.free?.includes(name) ? await spend.check(account) : undefined;
			if (stop && workflow.spend) {
				await workflow.spend.stop(input.input, checkpoint.state, run, stop.message);
				await rt.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), c);
				return;
			}
			const result = await step(input.input, checkpoint.state, run);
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

function runContext(
	runName: string,
	rt: any,
	c: Context,
	models: InstanceModels,
	workspaces: Workspaces,
	spend: (DurableSpend & { readonly account: SpendAccount }) | undefined,
): RunContext {
	return {
		runName,
		releaseWorkspace: (sandboxId) => workspaces.release(sandboxId),
		async readRecord(key) {
			let value: Json = null;
			await rt.commit(async (tx: any) => {
				value = copyJson((await tx.doc(Records, key, null)).value);
				return undefined;
			}, c);
			return value;
		},
		async writeRecord(key, value) {
			await rt.commit(async (tx: any) => {
				(await tx.doc(Records, key, null)).value = value;
				return undefined;
			}, c);
		},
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
					(await tx.doc(SubagentKeyDoc, child.id)).key = key;
				}
				childId = index.conversationId as ConversationId;
				return undefined;
			}, c);
			const child = await rt.conversation(childId, c);
			const submission = await child.submit({ type: "input", content: request.prompt, requestId: `agent:${key}` }, c);
			await submission.wait(c);
			if (spend) await recordSpend(spend, `${runName}/${key}`, runName, model.subscription, await rt.snapshot(UsageDoc, childId, c));
			const output = await rt.snapshot(AgentOutputDoc, childId, c);
			return (output?.value ?? undefined) as T | undefined;
		},
	};
}

/**
 * Report the Spend of a subagent conversation: pi-durable sums every model call of the conversation, failed attempts
 * included. The same key replaces the earlier report, so a step that runs again counts nothing twice.
 */
async function recordSpend(
	spend: DurableSpend & { readonly account: SpendAccount },
	key: string,
	runName: string,
	subscription: boolean,
	usage: { models: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } }> } | undefined,
): Promise<void> {
	for (const [name, u] of Object.entries(usage?.models ?? {})) {
		const slash = name.indexOf("/");
		await spend.record({
			key,
			runName,
			account: spend.account,
			provider: name.slice(0, slash),
			model: name.slice(slash + 1),
			tokens: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, totalTokens: u.totalTokens },
			cost: subscription ? null : u.cost.total,
		});
	}
}

/** A plain copy of a document value. A document value read in a commit cannot be used after the commit ends. */
function copyJson(value: Json): Json {
	return value === null || typeof value !== "object" ? value : (JSON.parse(JSON.stringify(value)) as Json);
}

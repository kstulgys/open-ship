// The Durable runtime module wraps pi-durable over one SQLite file. No other module imports pi-durable: its API
// changes between minor versions, so every use of it stays here.
//
// A Run is one pi-durable conversation with one workflow task. A workflow is a list of named steps; each step runs
// again from its start after a restart, so a step must make its side effects idempotent (Forge writes look for what
// an earlier attempt wrote before they write).
import { mkdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join, relative, resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	AgentDoc,
	configure,
	createRegistry,
	defineDoc,
	defineDocFamily,
	defineExtension,
	defineSignal,
	defineTask,
	defineTool,
	GenerationTask,
	Harness,
	hook,
	hookTask,
	LiveDoc,
	UsageDoc,
	type ConversationId,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { num, obj } from "@earendil-works/pi-schema";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ModelRoleName } from "../instance-config/instance-config.ts";
import {
	INSTANCE_PAYS,
	type InstanceModels,
	isPaymentRefusal,
	isPaymentRequired,
	modelErrorText,
	type PaidBy,
	paymentRefusalText,
	type RoleModel,
} from "../models/models.ts";
import type { ExecTarget } from "../sandbox/sandbox.ts";
import { ForgeAccessError, isTransientError } from "../shared/errors.ts";
import type { SpendAccount, SpendEntry, SpendStop } from "../spend/spend.ts";
import { CHECKOUT_TOOLS, checkoutEnv } from "./checkout-tools.ts";
import { createRunReader, type RunSummary, type RunView, type RunWatch, SubagentKeyDoc } from "./runs.ts";
import { copyJson, Records } from "./records.ts";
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

/**
 * What a step does next: run step `next`, end the Run, or sleep before step `next`. A sleep costs no process and no
 * model call. It ends at the next event that `DurableRuntime.signalRun` sends to the Run, or at `until` (a time on the
 * Instance clock), whichever comes first.
 */
export type StepResult<S> =
	| { readonly next: string; readonly state: S; readonly sleep?: { readonly until?: number } }
	| { readonly done: true };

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
	 * Give the model the coding tools (read, write, edit, bash) in this Sandbox. `environment` is the descriptor of its
	 * Sandbox environment, which `workspaces` gets with the Sandbox id. `scope` is the data that host tools of this
	 * conversation read and update.
	 */
	readonly workspace?: { readonly sandboxId: string; readonly environment: Json; readonly scope: Json };
	/** The data that host tools of this conversation read and update, for an agent with no `workspace`. */
	readonly scope?: Json;
	/** Host tools the model may call besides `output`. Register each one with `openDurableRuntime`. */
	readonly tools?: readonly HostTool[];
}

export interface RunContext {
	readonly runName: string;
	/** What pays for the model calls of this Run, as decided when it started. */
	readonly paidBy: PaidBy;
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
	/** Read a record and write `change(value)` in one commit, so two Runs that update it do not lose a change. */
	updateRecord(key: string, change: (value: Json) => Json): Promise<Json>;
	/** The Instance clock, in epoch milliseconds. */
	now(): number;
	/**
	 * The events that `DurableRuntime.signalRun` sent to this Run and that no earlier step took, oldest first. The
	 * events count as taken when the step ends, so a step that a restart cuts off gets them again.
	 */
	events(): Promise<Json[]>;
	/**
	 * Run a subagent like `agent`, inside a budget. Past `timeMs` (on the Instance clock, from the first call with this
	 * key) or past `costUsd`, the subagent is aborted and `stopped` says which limit ended it. A restart keeps the
	 * time the run started.
	 */
	agentWithin<T>(key: string, request: AgentRequest<T>, budget: AgentBudget): Promise<BudgetedResult<T>>;
	/**
	 * Why the subagent of `key` ended without an output: the model error (its class and the provider message, with
	 * no secret in it), the missing model, or the turn limit. `undefined` when it gave an output or no failure is known.
	 */
	agentError(key: string): Promise<string | undefined>;
	/**
	 * Say that this Run has only its last writes left, such as its completed Check. From then on, a request with
	 * `again: "when-idle"` starts the next Run of the name, and does not wait until this Run ends. Call it after the
	 * Run wrote each record that the next Run reads.
	 */
	finishing(): Promise<void>;
}

/** The time and the cost that one subagent may spend. */
export interface AgentBudget {
	readonly timeMs: number;
	readonly costUsd: number;
}

export interface BudgetedResult<T> {
	/** `undefined` when the subagent ended without an output, or a limit stopped it. */
	readonly value: T | undefined;
	readonly stopped?: "time" | "cost";
	/** The estimated cost of the subagent in US dollars. */
	readonly costUsd: number;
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
	/**
	 * A step that throws a transient error (see `isTransientError`) runs again, up to `STEP_ATTEMPTS` times in all. When
	 * it still throws, or throws another error, `fail` completes what the Run owns on the Forge (its Check) and says
	 * why, and the Run ends as failed. Without `fail`, the error faults the Run. `fail` may run again after a restart.
	 */
	fail?(input: I, state: S, run: RunContext, error: unknown): Promise<void>;
}

/**
 * Before each step that is not `free`, the Durable runtime asks whether the Run may continue. At a Spend limit it runs
 * `stop` instead of the step, and the Run ends. It also asks after each model response in such a step: a response that
 * reaches a Spend limit ends the subagent before its next model call, and then the Run ends with `stop`; only a Run whose model calls can go to the Instance Credential has a
 * Spend limit. A Run that nothing pays for (`PaidBy` `none`) runs `stop` after its `start` step. The runtime also
 * runs `stop` when the provider rejects the Personal sign-in that pays for the Run. `stop` may run again after a
 * restart, so its writes must be idempotent.
 */
export interface WorkflowSpend<I, S> {
	account(input: I): SpendAccount;
	/** The Model roles that the Run may call. They decide what pays, so they must not change during the Run. */
	roles(input: I): readonly ModelRoleName[];
	/** Steps that make no model call, so a Spend limit does not stop them. */
	readonly free?: readonly string[];
	/** Clean up and tell the pull request why the Run stopped. */
	stop(input: I, state: S, run: RunContext, stop: RunStop): Promise<void>;
	/**
	 * A limit that can lift later (`RunStop.pausable`) stopped the step: with `pause`, the Run does not end. `pause` gets the
	 * state from before the step and gives the next step, as a step does, usually a sleep. Without it, `stop` runs.
	 * `pause` may run again after a restart, so its writes must be idempotent.
	 */
	pause?(input: I, state: S, run: RunContext, stop: RunStop): Promise<StepResult<S>>;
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

/** The request IDs handled on one UTC day (`YYYY-MM-DD`), so that pruning finds them. */
const RequestDay = defineDocFamily<{ ids: string[] }, null>({
	kind: "openship.request-day",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ ids: [] }),
	// Each handled request adds one ID: store small deltas, and the whole list only now and then.
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 100,
});

/** The days that have a RequestDay document, oldest first. */
const RequestDays = defineDoc<{ days: string[] }>({
	kind: "openship.request-days",
	version: 1,
	scope: "session",
	initial: () => ({ days: [] }),
	checkpointWhen: () => true,
});

/**
 * How long a handled request ID is kept. GitHub redelivers a webhook delivery for a few days only; the margin is wide.
 * Request IDs handled before pruning existed have no RequestDay and are kept.
 */
export const REQUEST_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The UTC day of a time on the Instance clock, as `YYYY-MM-DD`. */
function dayOf(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

/** Mark `requestId` handled in this commit: false when it was handled before. */
/**
 * Why a request to start a Run would start nothing, read without a change: its request ID was handled, or the Run
 * exists (`again: "never"`) or runs (`again: "when-idle"`). `undefined` when it would start.
 */
async function startBlocked(tx: any, run: { readonly name: string; readonly requestId: string; readonly again?: string }): Promise<StartRunResult | undefined> {
	if ((await tx.doc(Requests, run.requestId, null)).handled) return "duplicate-request";
	const index = await tx.doc(RunIndex, run.name, null);
	if (index.conversationId === null) return undefined;
	if (run.again !== "when-idle") return "run-exists";
	const series = await tx.doc(RunSeries, run.name, null);
	return (await latestRunActive(tx, run.name, series, index.conversationId)) ? "run-active" : undefined;
}

/**
 * Whether the latest Run of the series of `name` still runs. `firstConversationId` is the conversation of the first Run
 * of the series. A Run that called `RunContext.finishing` does not count: it has only its last writes left.
 */
async function latestRunActive(tx: any, name: string, series: { count: number; latest: number | null }, firstConversationId: number): Promise<boolean> {
	const latestName = series.latest === null ? name : `${name}/${series.count}`;
	if ((await tx.doc(RunFinishing, latestName, null)).finishing) return false;
	const tasks = await tx.scanTasks({ conversationId: series.latest ?? firstConversationId }, 10);
	return tasks.items.some((t: any) => t.state.status !== "terminal" && t.state.status !== "completing");
}

async function claim(tx: any, requestId: string, now: number): Promise<boolean> {
	const request = await tx.doc(Requests, requestId, null);
	if (request.handled) return false;
	request.handled = true;
	const day = dayOf(now);
	const handled = await tx.doc(RequestDay, day, null);
	if (handled.ids.length === 0) {
		const index = await tx.doc(RequestDays);
		if (!index.days.includes(day)) index.days.push(day);
	}
	handled.ids.push(requestId);
	return true;
}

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

/** The Runs that called `RunContext.finishing`, by Run name. */
const RunFinishing = defineDocFamily<{ finishing: boolean }, null>({
	kind: "openship.run-finishing",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ finishing: false }),
	checkpointWhen: () => true,
});

/** Events sent to a Run with `signalRun` that its steps have not taken yet, by Run name. */
const Inbox = defineDocFamily<{ seq: number; events: { seq: number; event: Json }[] }, null>({
	kind: "openship.inbox",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ seq: 0, events: [] }),
	checkpointWhen: () => true,
});

/**
 * Wakes a sleeping Run. Each sleep has a fresh key, `sleep-<n>` for the n-th sleep of the task, because pi-durable
 * does not let a task sleep again on a key that woke a sleep or that a timed wake marked expired. `signalRun` signals
 * the key of the sleep that the task is in now. Runs that went to sleep before this scheme sleep on `wake-<seq>`, the
 * key of the first event they have not taken; they get that key the same way.
 */
const Wake = defineSignal({ name: "openship.wake", version: 1, schema: obj({ seq: num() }) });

// ---------------------------------------------------------------------------------------------------------------
// Runtime

/**
 * `run-active`: a Run of this name is still running (only with `again: "when-idle"`). `spend-stopped`: the
 * `spendStopped` check of the start stopped it.
 */
export type StartRunResult = "started" | "duplicate-request" | "run-exists" | "run-active" | "spend-stopped";

/** `no-run`: no Run of this name is running, so nothing took the event. */
export type SignalRunResult = "delivered" | "duplicate-request" | "no-run";

/**
 * The clock of the Instance. Tests give a clock they can move forward; the default is the system clock with
 * `setTimeout`. `setTimer` calls `callback` once, about `delayMs` later on this clock, and returns a function that
 * disarms it; `background` timers only free memory and must not keep the process alive.
 */
export interface Clock {
	now(): number;
	setTimer(callback: () => void, delayMs: number, background: boolean): (() => void) | undefined;
}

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
			 * the name has ended, start another one, named `<name>/2` and so on; while one runs, start nothing. A Run that
			 * called `RunContext.finishing` counts as ended.
			 */
			readonly again?: "never" | "when-idle";
			/**
			 * The Payer: the GitHub login of the Member who causes the Run. When the Payer's Personal sign-in works,
			 * it pays for the Run. The Run keeps this choice, so a restart does not change it.
			 */
			readonly payer?: string;
			/**
			 * The Spend check before the Run starts: true when a Spend limit stops it (and the caller said so on the pull
			 * request). The runtime calls it only when a model call of the Run can go to the Instance Credential, as the
			 * Payer decision of this start says.
			 */
			readonly spendStopped?: () => Promise<boolean>;
		},
	): Promise<StartRunResult>;
	/**
	 * Send an event to the running Run named `name` (the latest of its series), and wake it when it sleeps. Each
	 * `requestId` reaches a Run once.
	 */
	signalRun(name: string, requestId: string, event: Json): Promise<SignalRunResult>;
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
	/**
	 * Finds the Sandbox of a workspace from its id and the descriptor of its Sandbox environment (`null` for a workspace
	 * from before the descriptor existed). Without it, no agent can have a workspace.
	 */
	readonly workspaces?: (sandboxId: string, environment: Json) => Promise<ExecTarget | undefined>;
	readonly onError?: (error: unknown) => void;
	/** Without it, no Spend is recorded. */
	readonly spend?: DurableSpend;
	/** The clock that sleeping Runs wake on; default the system clock. */
	readonly clock?: Clock;
	/** The URL of the "My AI subscription" page of the dashboard, for the comments of Runs that no Personal sign-in pays for. */
	readonly mySignInUrl?: string;
}

/** `paidBy`: decided when the Run starts. Runs that started before it existed have none: the Instance pays. */
type TaskInput = { runName: string; input: Json; paidBy?: PaidBy };
/** `cursor`: the sequence number of the last event the Run took. `sleeps`: how many times the task went to sleep. */
type TaskState = { phase: string; state: Json; cursor?: number; sleeps?: number };

/** The SQLite file of the Durable runtime in the data folder. */
function storageFile(dataDir: string): string {
	return join(dataDir, "state.sqlite");
}

/**
 * True when the SQLite storage in `dataDir` answers a read. It reads with a new read-only connection, because the
 * connection of the runtime can answer from its cache after the file is gone or broken.
 */
export function storageAnswers(dataDir: string): boolean {
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(storageFile(dataDir), { readOnly: true });
		db.prepare("SELECT count(*) FROM sqlite_master").get();
		return true;
	} catch {
		return false;
	} finally {
		db?.close();
	}
}

export async function openDurableRuntime(options: OpenDurableOptions): Promise<DurableRuntime> {
	const { models } = options;
	const workspaces = workspaceEnvs(options.workspaces ?? (async () => undefined));
	const clock = options.clock ?? SYSTEM_CLOCK;
	const followers: Followers = new Map();
	const tasks = new Map(
		options.workflows.map(
			(w) =>
				[
					w.name,
					workflowTask(w, models, workspaces, options.spend, clock, options.mySignInUrl ?? "/me/sign-in", followers, options.onError ?? (() => {}), options.dataDir),
				] as const,
		),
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
			tasks: [...tasks.values(), SpendStopTask],
			hooks: [
				hook(GenerationTask, {
					// Each model response of a subagent goes to the `agent` call that waits for the subagent, if one does.
					// pi-durable reads the error text after this hook to decide on a retry, so a 402 gets a text that
					// it never tries again.
					afterResponse: (message, api) => {
						if (message.stopReason === "error" && isPaymentRefusal(message)) message.errorMessage = paymentRefusalText(message.errorMessage);
						return followers.get(Number(api.conversationId))?.response(message);
					},
					// A response reached a Spend limit: the round ends before the next model call.
					afterTools: (_assistant, _results, api) => {
						const follower = followers.get(Number(api.conversationId));
						if (follower?.reached === undefined) return undefined;
						follower.cut = true;
						return { tasks: [hookTask(SpendStopTask, null)] };
					},
				}),
			],
		}),
	);
	await mkdir(options.dataDir, { recursive: true });
	const storage = await openNodeSqliteStorage(storageFile(options.dataDir));
	const harness = await Harness.open(
		storage,
		{
			models: () => models.collection,
			registry,
			identity: { attribution: null },
			// An agent with a checkout sees that folder and nothing else; an agent with a workspace works in its Sandbox.
			// A subagent keeps its checkout relative to the data folder, so a data folder restored to another path works.
			env: async (target, c) => (target.cwd ? checkoutEnv(resolve(options.dataDir, target.cwd)) : workspaces.env(target, c)),
			onReport: (report) => options.onError?.(report),
			...(options.clock && {
				now: () => options.clock!.now(),
				setTimer: (callback: () => void, delayMs: number, o: { readonly background: boolean }) =>
					options.clock!.setTimer(callback, delayMs, o.background),
			}),
		},
		ctx,
	);
	harness.resume();
	const runs = createRunReader(harness, options.workflows, ctx);

	/** Forget the request IDs of each day that ended more than `REQUEST_RETENTION_MS` ago, one day per commit. */
	async function pruneRequests(): Promise<void> {
		const cutoff = dayOf(clock.now() - REQUEST_RETENTION_MS);
		for (;;) {
			const pruned = await harness.commit(async (tx) => {
				const index = await tx.doc(RequestDays);
				// The list is in the order the days were added. A clock that moved back adds an older day after a newer one.
				const day = index.days.filter((d: string) => d < cutoff).sort()[0];
				if (day === undefined) return false;
				const handled = await tx.doc(RequestDay, day, null);
				for (const id of handled.ids) await tx.retireDoc(Requests, id);
				await tx.retireDoc(RequestDay, day);
				index.days.splice(index.days.indexOf(day), 1);
				return true;
			}, ctx);
			if (!pruned) return;
		}
	}
	let closed = false;
	let disarmPrune: (() => void) | undefined;
	let pruning: Promise<void> = Promise.resolve();
	const prune = () => {
		pruning = pruning
			.then(pruneRequests)
			.catch((error) => options.onError?.(error))
			.finally(() => {
				if (!closed) disarmPrune = clock.setTimer(prune, DAY_MS, true);
			});
	};
	prune();
	await pruning;

	return {
		async startRun(workflow, run) {
			const task = tasks.get(workflow.name);
			if (!task) throw new Error(`Workflow ${workflow.name} is not registered`);
			// The one Payer decision of the Run: the Spend checks and every step use it.
			const roles = workflow.spend?.roles(run.input) ?? [];
			const paidBy = await models.paidBy(run.payer, roles);
			if (run.spendStopped && models.instanceMayPay(paidBy, roles)) {
				// A request that starts nothing (a duplicate, a Run that exists or runs) never checks the Spend, so it never
				// says that a Spend limit stopped it.
				const blocked = await harness.commit((tx) => startBlocked(tx, run), ctx);
				if (blocked !== undefined) return blocked;
				if (await run.spendStopped()) return "spend-stopped";
			}
			return harness.commit(async (tx): Promise<StartRunResult> => {
				if (!(await claim(tx, run.requestId, clock.now()))) return "duplicate-request";
				let name = run.name;
				let index = await tx.doc(RunIndex, run.name, null);
				let series: { count: number; latest: number | null } | undefined;
				if (index.conversationId !== null) {
					if (run.again !== "when-idle") return "run-exists";
					series = await tx.doc(RunSeries, run.name, null);
					if (await latestRunActive(tx, run.name, series, index.conversationId)) return "run-active";
					series.count += 1;
					name = `${run.name}/${series.count}`;
					index = await tx.doc(RunIndex, name, null);
				}
				const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
				index.conversationId = conversation.id;
				if (series) series.latest = conversation.id;
				await tx.createTask(task, { runName: name, input: run.input, paidBy } satisfies TaskInput, {
					ownership: { kind: "conversation" },
					conversationId: conversation.id,
				});
				return "started";
			}, ctx);
		},
		signalRun(name, requestId, event) {
			return harness.commit(async (tx): Promise<SignalRunResult> => {
				const index = await tx.doc(RunIndex, name, null);
				if (index.conversationId === null) return "no-run";
				const series = await tx.doc(RunSeries, name, null);
				const runName = series.latest === null ? name : `${name}/${series.count}`;
				const conversationId = (series.latest ?? index.conversationId) as ConversationId;
				const tasks = await tx.scanTasks({ conversationId }, 10);
				const task = tasks.items.find((t) => t.state.status !== "terminal" && t.state.status !== "completing");
				if (!task) return "no-run";
				if (!(await claim(tx, `signal:${runName}:${requestId}`, clock.now()))) return "duplicate-request";
				const inbox = await tx.doc(Inbox, runName, null);
				inbox.seq += 1;
				inbox.events.push({ seq: inbox.seq, event });
				if (task.abortRequested) return "no-run";
				// The event waits in the Inbox. A Run that sleeps now wakes on the key of its sleep. A Run that does not
				// sleep takes the event before it can sleep again (see `workflowTask`), so it needs no signal. A sleep
				// past its deadline answers "closed": its timed wake comes next, and the step after it takes the event.
				const state = task.state;
				if (state.status === "sleeping") {
					for (const key of state.signals ?? []) {
						if (key.signal === Wake.name) await tx.signal(task.id, Wake, key.key, { seq: inbox.seq });
					}
				}
				return "delivered";
			}, ctx);
		},
		claimRequest(requestId) {
			return harness.commit((tx) => claim(tx, requestId, clock.now()), ctx);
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
			closed = true;
			disarmPrune?.();
			await pruning;
			await harness.close(ctx);
			workspaces.closeAll();
		},
	};
}

type Workspaces = ReturnType<typeof workspaceEnvs>;

export const SYSTEM_CLOCK: Clock = {
	now: () => Date.now(),
	setTimer(callback, delayMs, background) {
		const timer = setTimeout(callback, Math.min(Math.max(delayMs, 0), 2 ** 31 - 1));
		if (background) timer.unref();
		return () => clearTimeout(timer);
	},
};

/** How many times a step runs before its transient error fails the Run, and the wait before each retry. */
export const STEP_ATTEMPTS = 3;
const STEP_RETRY_DELAYS_MS = [1_000, 5_000];

/** How often a budgeted subagent's cost is read while it runs, in real milliseconds. */
const COST_POLL_MS = 50;

function workflowTask(
	workflow: Workflow<Json, Json>,
	models: InstanceModels,
	workspaces: Workspaces,
	spend: DurableSpend | undefined,
	clock: Clock,
	mySignInUrl: string,
	followers: Followers,
	onError: (error: unknown) => void,
	dataDir: string,
) {
	const phases: Record<string, (task: any, runtime: any, context: Context) => Promise<void>> = {};
	for (const [name, step] of Object.entries(workflow.steps)) {
		phases[name] = async (task, rt, c) => {
			const input = task.input as TaskInput;
			const checkpoint = task.state.checkpoint as TaskState;
			const account = workflow.spend?.account(input.input);
			const inbox = { cursor: checkpoint.cursor ?? 0, taken: checkpoint.cursor ?? 0 };
			const paidBy = input.paidBy ?? INSTANCE_PAYS;
			// The Spend limits count only what the Instance pays: they apply when a model call can go to the Instance Credential.
			const limited = Boolean(
				workflow.spend && !workflow.spend.free?.includes(name) && models.instanceMayPay(paidBy, workflow.spend.roles(input.input)),
			);
			const runSpend = spend && account && { ...spend, account, limited };
			const run = runContext(input.runName, paidBy, rt, c, models, workspaces, runSpend, inbox, clock, followers, dataDir);
			const stopRun = async (stop: RunStop): Promise<void> => {
				await workflow.spend?.stop(input.input, checkpoint.state, run, stop);
				await rt.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), c);
			};
			// A Run that nothing pays for does only its first step (the Review creates its Check there), then ends.
			if (workflow.spend && name !== workflow.start && paidBy.type === "none") return stopRun(notPaidStop(paidBy, mySignInUrl));
			// A pausable stop pauses a workflow that can pause; each other stop ends the Run.
			const pause = (stop: RunStop) => (stop.pausable && workflow.spend?.pause ? workflow.spend.pause : undefined);
			let result: StepResult<Json> | undefined;
			let limit: SpendStop | undefined;
			const failRun = async (state: Json, error: unknown): Promise<void> => {
				onError(error);
				await workflow.fail!(input.input, state, run, error);
				const message = error instanceof Error ? error.message : String(error);
				return rt.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }), c);
			};
			for (let attempt = 1; result === undefined; attempt++) {
				try {
					// The Spend check can read the Repo config. When the Forge fails, the check fails as the step does: the
					// `fail` hook removes what the Run holds, such as a Sandbox.
					limit = spend && account && limited ? await spend.check(account) : undefined;
					if (limit) break;
					result = await step(input.input, checkpoint.state, run);
				} catch (error) {
					// A Spend limit, a 402 or a rejected Personal sign-in stops the Run: the step does not run again.
					if (error instanceof RunStopError) {
						if (!workflow.spend) throw error;
						const stop = error.runStop(mySignInUrl);
						const paused = pause(stop);
						if (!paused) return stopRun(stop);
						result = await paused(input.input, checkpoint.state, run, stop);
						break;
					}
					// A step cut off by an Instance stop runs again after the restart; it did not fail.
					if (!workflow.fail || c.abortSignal?.aborted) throw error;
					// With no access to the Forge, a retry and the fail hook (which writes to the Forge) fail the same way.
					if (error instanceof ForgeAccessError) {
						onError(error);
						return rt.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message: error.message } } }), c);
					}
					if (attempt < STEP_ATTEMPTS && isTransientError(error)) {
						onError(error);
						await new Promise<void>((resolve) => {
							const disarm = clock.setTimer(resolve, STEP_RETRY_DELAYS_MS[attempt - 1]!, false);
							c.abortSignal?.addEventListener("abort", () => (disarm?.(), resolve()), { once: true });
						});
						continue;
					}
					return failRun(checkpoint.state, error);
				}
			}
			if (result === undefined && limit) {
				const stop = spendStop(limit);
				const paused = pause(stop);
				if (!paused) return stopRun(stop);
				result = await paused(input.input, checkpoint.state, run, stop);
			}
			const outcome: StepResult<Json> = result!;
			try {
				await rt.commit(async (tx: any) => {
					if (inbox.taken > inbox.cursor) {
						const doc = await tx.doc(Inbox, input.runName, null);
						doc.events = doc.events.filter((e: { seq: number }) => e.seq > inbox.taken).map((e: any) => copyJson(e));
					}
					if ("done" in outcome) return { status: "terminal", outcome: { status: "completed", result: null } };
					const sleeps = checkpoint.sleeps ?? 0;
					const next: TaskState = { phase: outcome.next, state: outcome.state, cursor: inbox.taken, sleeps };
					if (!outcome.sleep) return { status: "running", checkpoint: next };
					// An event that came after the step read the Inbox ends the sleep at once: the next step takes it.
					const pending = (await tx.doc(Inbox, input.runName, null)).events.some((e: { seq: number }) => e.seq > inbox.taken);
					if (pending) return { status: "running", checkpoint: next };
					return {
						status: "sleeping",
						...(outcome.sleep.until !== undefined && { until: outcome.sleep.until }),
						signals: [Wake.key(`sleep-${sleeps + 1}`)],
						checkpoint: { ...next, sleeps: sleeps + 1 },
					};
				}, c);
			} catch (error) {
				// As for a step: an Instance stop cuts the commit off, and the step runs again after the restart.
				if (!workflow.fail || c.abortSignal?.aborted) throw error;
				// The commit did not save the step's state, so the fail hook gets the state from before the step.
				return failRun(checkpoint.state, error);
			}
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

/**
 * Why a Run ends before its next step. `spend`: a Spend limit; `not-paid`: nothing pays for the Run (`PaidBy` `none`),
 * so it does not start; `sign-in-rejected`: the provider rejected the Personal sign-in that pays for it; `payment`: a
 * model provider refused a model call with HTTP 402. `message` says why (it names the Spend limit, or the Payer and the
 * "My AI subscription" page); `title` is a short form for a Check title.
 */
export interface RunStop {
	readonly reason: "spend" | "not-paid" | "sign-in-rejected" | "payment";
	readonly title: string;
	readonly message: string;
	/**
	 * A limit that can lift later: a monthly Spend limit (Spend starts again in the next calendar month, UTC) or the
	 * model payment limit. A Run that can wait (a Steward session) pauses at it and does not end.
	 */
	readonly pausable?: boolean;
}

/**
 * A model provider refused a model call with HTTP 402: the model payment limit of the account that pays for the call
 * is reached. The message names no provider. The Run is not tried again until the next event.
 */
const PAYMENT_STOP: RunStop = {
	reason: "payment",
	title: "Stopped: model payment limit reached",
	message:
		"the model payment limit is reached. The model provider refused a model call because of payment (HTTP 402). The account that pays for the model calls must raise its limit or add credit. Open Ship calls the model again at the next event.",
	pausable: true,
};

/** The stop of a Spend limit. A monthly limit lifts in the next calendar month, so a Run can pause at it. */
function spendStop(limit: SpendStop): RunStop {
	return { reason: "spend", title: "Stopped: Spend limit reached", message: limit.message, ...(limit.monthly && { pausable: true }) };
}

type PersonalPaidBy = Extract<PaidBy, { type: "personal" }>;

/**
 * An error that stops a Run with a `RunStop` and does not fail it. `agent` and `agentWithin` throw one; a step that
 * catches errors must throw it on, so that the runtime stops the Run (or pauses it, for a pausable stop).
 */
export abstract class RunStopError extends Error {
	/** The stop that the runtime gives the workflow. `mySignInUrl` is the "My AI subscription" page of the dashboard. */
	abstract runStop(mySignInUrl: string): RunStop;
}

/** The provider rejected the Personal sign-in that pays for the Run, so the Member must connect again. */
export class PersonalSignInRejected extends RunStopError {
	readonly paidBy: PersonalPaidBy;
	constructor(paidBy: PersonalPaidBy) {
		super(`The provider rejected the Personal sign-in of ${paidBy.login}`);
		this.paidBy = paidBy;
	}
	runStop(mySignInUrl: string): RunStop {
		return rejectedStop(this.paidBy, mySignInUrl);
	}
}

/**
 * A model response of a subagent reached a Spend limit of its Run, so the subagent was stopped before its next model
 * call. The Run ends with the Spend limit comment.
 */
export class SpendLimitReached extends RunStopError {
	readonly stop: SpendStop;
	constructor(stop: SpendStop) {
		super(`Spend limit reached: ${stop.message}`);
		this.stop = stop;
	}
	runStop(): RunStop {
		return spendStop(this.stop);
	}
}

/** A model provider refused a model call of a subagent with HTTP 402. The Run stops or pauses, as at a monthly Spend limit. */
export class ModelPaymentRefused extends RunStopError {
	constructor() {
		super("The model payment limit is reached");
	}
	runStop(): RunStop {
		return PAYMENT_STOP;
	}
}

/** A model response as the `afterResponse` hook gets it: the model and the usage of this one response. */
type ModelResponse = { readonly provider: string; readonly model: string; readonly usage: ResponseUsage };
type ResponseUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { total: number } };
type ConversationUsage = { models: Record<string, ResponseUsage> };

/**
 * An `agent` call that waits for a subagent: it takes each model response of the subagent. `reached`: a response
 * reached a Spend limit of the Run. `cut`: the hooks then ended the round of the subagent before its next model call.
 */
type Follower = { response(response: ModelResponse): Promise<void>; reached?: SpendStop; cut?: boolean };
/** The followers of the subagents that `agent` calls wait for now, by conversation. */
type Followers = Map<number, Follower>;

/** Ends the round of a subagent after its tools ran, as a round whose tool calls all asked to terminate. */
const SpendStopTask = defineTask<null, { phase: string }, { terminate: true }>({
	name: "openship.spend-stop",
	version: 1,
	initial: () => ({ phase: "stop" }),
	phases: {
		stop: (_task: unknown, rt: any, c: Context) => rt.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }), c),
	} as never,
	abort: (_task, rt, c) => rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), c),
});

/** How a Run that `stop` ended says so: a Run that nothing pays for did not start; the others stopped. */
export function stopVerb(stop: RunStop): string {
	return stop.reason === "not-paid" ? "did not start" : "stopped";
}

function notPaidStop(paidBy: Extract<PaidBy, { type: "none" }>, mySignInUrl: string): RunStop {
	const { payer, role, provider } = paidBy;
	let message: string;
	if (paidBy.fallbackPayer && role !== undefined) {
		message = `@${payer} is the Fallback Payer of this Instance, and the Personal sign-in of @${payer} (${provider}) has no model for the ${role} role. The Operator can map a model of ${provider} to the ${role} role, or @${payer} can connect a subscription of a provider that each role has a model for, on My AI subscription: ${mySignInUrl}`;
	} else if (paidBy.fallbackPayer) {
		message = `@${payer} is the Fallback Payer of this Instance and has no working Personal sign-in. @${payer}, connect your subscription on My AI subscription, then start the Run again: ${mySignInUrl}`;
	} else if (payer === undefined) {
		message = `No Member pays for this Run: no Member caused it, or a bot did. On this Instance only Personal sign-ins pay for Runs, and a Member's Personal sign-in pays only for the Runs that the Member causes. See My AI subscription: ${mySignInUrl}`;
	} else if (role !== undefined) {
		message = `The Personal sign-in of @${payer} (${provider}) has no model for the ${role} role, and on this Instance only Personal sign-ins pay for Runs. The Operator can map a model of ${provider} to the ${role} role, or @${payer} can connect a subscription of a provider that each role has a model for, on My AI subscription: ${mySignInUrl}`;
	} else {
		message = `@${payer} has no working Personal sign-in, and on this Instance only Personal sign-ins pay for Runs. @${payer}, connect your subscription on My AI subscription, then start the Run again: ${mySignInUrl}`;
	}
	return { reason: "not-paid", title: "Not started: no Personal sign-in pays", message };
}

function rejectedStop(paidBy: PersonalPaidBy, mySignInUrl: string): RunStop {
	return {
		reason: "sign-in-rejected",
		title: "Stopped: Personal sign-in rejected",
		message: `${paidBy.provider} rejected the Personal sign-in of @${paidBy.login}, so this Run ended. @${paidBy.login}, connect your subscription again on My AI subscription: ${mySignInUrl}`,
	};
}

function runContext(
	runName: string,
	paidBy: PaidBy,
	rt: any,
	c: Context,
	models: InstanceModels,
	workspaces: Workspaces,
	spend: (DurableSpend & { readonly account: SpendAccount; readonly limited: boolean }) | undefined,
	inbox: { readonly cursor: number; taken: number },
	clock: Clock,
	followers: Followers,
	dataDir: string,
): RunContext {
	/** The estimated cost in US dollars of a subagent conversation. */
	async function costOf(childId: ConversationId): Promise<number> {
		const usage = (await rt.snapshot(UsageDoc, childId, c)) as { models?: Record<string, any> } | undefined;
		let costUsd = 0;
		for (const [id, u] of Object.entries(usage?.models ?? {})) {
			const slash = id.indexOf("/");
			costUsd += models.estimateCost(id.slice(0, slash), id.slice(slash + 1), u);
		}
		return costUsd;
	}

	/** The subagents that `subagent` moved to another model in this run of the Run, with that model. */
	const moved = new Map<number, string>();

	/**
	 * Submit the prompt of a subagent once, and wait for its run. The conversation resumes on its own after a restart,
	 * before the Run moves it to the model of the current Instance config, so its run can fail on the old model, which
	 * may be gone. A moved subagent whose run failed goes on once more, on the new model.
	 */
	async function runSubagent(child: any, key: string, request: AgentRequest<unknown>, childId: ConversationId): Promise<void> {
		const submission = await child.submit({ type: "input", content: request.prompt, requestId: `agent:${key}` }, c);
		await submission.wait(c);
		const model = moved.get(Number(childId));
		if (model === undefined) return;
		moved.delete(Number(childId));
		const live = (await rt.snapshot(LiveDoc, childId, c)) as { runFailure?: unknown } | undefined;
		if (live?.runFailure === undefined) return;
		const again = await child.submit({ type: "input", content: "Continue the task above.", requestId: `agent:${key}:on ${model}` }, c);
		await again.wait(c);
	}

	/**
	 * Create the subagent conversation of `key` the first time; return its id. A Run that resumes after a restart
	 * finds the conversation, and moves it to the model of its role in the current Instance config: a save of the
	 * Payment path restarts the Instance with other providers, and the old provider may be gone.
	 */
	async function subagent<T>(key: string, request: AgentRequest<T>): Promise<ConversationId> {
		const model = models.role(request.role, paidBy);
		let childId: ConversationId | undefined;
		await rt.commit(async (tx: any) => {
			const index = await tx.doc(SubagentIndex, `${rt.taskId}/${key}`, null);
			if (index.conversationId !== null) {
				const stored = (await tx.doc(AgentDoc, index.conversationId)).model as { provider: string; modelId: string } | undefined;
				if (stored?.provider !== model.provider || stored?.modelId !== model.modelId) {
					await configure(tx, index.conversationId, {
						model: { provider: model.provider, modelId: model.modelId },
						thinkingLevel: model.thinking ?? null,
					});
					moved.set(Number(index.conversationId), `${model.provider}/${model.modelId}`);
				}
			} else {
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
					...(request.checkout !== undefined && { cwd: relative(dataDir, resolve(request.checkout)) }),
					maxTurns: request.maxTurns ?? 20,
				});
				if (request.workspace) {
					const workspace = await tx.doc(WorkspaceDoc, child.id);
					workspace.sandboxId = request.workspace.sandboxId;
					workspace.environment = request.workspace.environment;
					workspace.scope = request.workspace.scope;
				} else if (request.scope !== undefined) {
					(await tx.doc(WorkspaceDoc, child.id)).scope = request.scope;
				}
				index.conversationId = child.id;
				(await tx.doc(SubagentKeyDoc, child.id)).key = key;
			}
			childId = index.conversationId as ConversationId;
			return undefined;
		}, c);
		return childId!;
	}

	/**
	 * Record the Spend of a subagent after each of its model responses, so that the ledger and other Runs see it before
	 * the subagent ends. When the Run has a Spend limit and a response reaches it, the hooks end the round of the
	 * subagent before its next model call. The record at the end of the subagent (`finish`) replaces these records.
	 * Call `stop` when the subagent ended; `cut` then gives the Spend limit that ended its round early, if one did.
	 */
	async function followSpend(key: string, request: AgentRequest<unknown>, childId: ConversationId): Promise<{ stop(): Promise<void>; cut(): SpendStop | undefined }> {
		const id = Number(childId);
		if (!spend) return { stop: async () => undefined, cut: () => undefined };
		const model = models.role(request.role, paidBy);
		// What the conversation used before (a restart resumes it), plus each response from now on.
		const usage = (copyJson((await rt.snapshot(UsageDoc, childId, c)) ?? null) ?? { models: {} }) as ConversationUsage;
		usage.models ??= {};
		// The hook work in flight. pi-durable awaits each `afterResponse` hook before it commits the response, so the
		// subagent does not end while a hook runs. If an abort (`agentWithin` at its budget) ends the wait first, `stop`
		// waits for the hook work, so that `finish` records last and the cut is final.
		const inFlight = new Set<Promise<void>>();
		let stopped = false;
		const record = async (response: ModelResponse): Promise<void> => {
			const name = `${response.provider}/${response.model}`;
			const sum = (usage.models[name] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } });
			sum.input += response.usage.input;
			sum.output += response.usage.output;
			sum.cacheRead += response.usage.cacheRead;
			sum.cacheWrite += response.usage.cacheWrite;
			sum.totalTokens += response.usage.totalTokens;
			sum.cost = { total: sum.cost.total + response.usage.cost.total };
			await recordSpend(spend, `${runName}/${key}`, runName, model, usage);
			if (spend.limited && follower.reached === undefined) follower.reached = await spend.check(spend.account);
		};
		const follower: Follower = {
			response(response) {
				if (stopped) return Promise.resolve();
				const work = record(response);
				inFlight.add(work);
				return work.finally(() => inFlight.delete(work));
			},
		};
		followers.set(id, follower);
		return {
			async stop() {
				stopped = true;
				followers.delete(id);
				await Promise.allSettled([...inFlight]);
			},
			cut: () => (follower.cut ? follower.reached : undefined),
		};
	}

	async function finish<T>(key: string, request: AgentRequest<T>, childId: ConversationId): Promise<T | undefined> {
		const model = models.role(request.role, paidBy);
		if (spend) await recordSpend(spend, `${runName}/${key}`, runName, model, await rt.snapshot(UsageDoc, childId, c));
		const output = await rt.snapshot(AgentOutputDoc, childId, c);
		const value = (output?.value ?? undefined) as T | undefined;
		// A model call that a rejected refresh failed sets the Member's state to needs-reconnect: the Run ends.
		if (value === undefined && paidBy.type === "personal") {
			const signIn = await models.personalSignIns?.read(paidBy.login).catch(() => undefined);
			if (signIn?.state === "needs-reconnect") throw new PersonalSignInRejected(paidBy);
		}
		// A model call that the provider refused with 402 is not retried: the Run stops or pauses.
		if (value === undefined) {
			const failure = (await rt.snapshot(LiveDoc, childId, c)) as { runFailure?: { reason: string; detail?: string } } | undefined;
			if (failure?.runFailure?.reason === "model_error" && isPaymentRequired(failure.runFailure.detail ?? "")) throw new ModelPaymentRefused();
		}
		return value;
	}

	return {
		runName,
		paidBy,
		now: () => rt.now(),
		async events() {
			const doc = (await rt.snapshot(Inbox, runName, c)) as { events: { seq: number; event: Json }[] } | undefined;
			const fresh = (doc?.events ?? []).filter((e) => e.seq > inbox.cursor);
			if (fresh.length > 0) inbox.taken = Math.max(inbox.taken, fresh[fresh.length - 1]!.seq);
			return fresh.map((e) => copyJson(e.event));
		},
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
		async finishing() {
			await rt.commit(async (tx: any) => {
				(await tx.doc(RunFinishing, runName, null)).finishing = true;
				return undefined;
			}, c);
		},
		async updateRecord(key, change) {
			let value: Json = null;
			await rt.commit(async (tx: any) => {
				const doc = await tx.doc(Records, key, null);
				value = change(copyJson(doc.value));
				doc.value = value;
				return undefined;
			}, c);
			return copyJson(value);
		},
		async agent<T>(key: string, request: AgentRequest<T>): Promise<T | undefined> {
			const childId = await subagent(key, request);
			const child = await rt.conversation(childId, c);
			const follow = await followSpend(key, request, childId);
			try {
				await runSubagent(child, key, request, childId);
			} finally {
				await follow.stop();
			}
			const value = await finish(key, request, childId);
			// A subagent that handed back its output ended on its own: only one cut off before that stops the Run.
			const cut = follow.cut();
			if (cut && value === undefined) throw new SpendLimitReached(cut);
			return value;
		},
		async agentError(key) {
			let childId: ConversationId | null = null;
			await rt.commit(async (tx: any) => {
				childId = (await tx.doc(SubagentIndex, `${rt.taskId}/${key}`, null)).conversationId as ConversationId | null;
				return undefined;
			}, c);
			if (childId === null) return undefined;
			const failure = ((await rt.snapshot(LiveDoc, childId, c)) as { runFailure?: { reason: string; detail?: string } } | undefined)
				?.runFailure;
			if (failure?.reason === "model_error") return modelErrorText(failure.detail ?? "no message");
			if (failure?.reason === "no_model") return `No model: ${failure.detail ?? "the model is missing"}`;
			if (failure?.reason === "turn_limit") return `The model reached its turn limit after ${failure.detail ?? "its last turn"}`;
			return undefined;
		},
		async agentWithin<T>(key: string, request: AgentRequest<T>, budget: AgentBudget): Promise<BudgetedResult<T>> {
			const childId = await subagent(key, request);
			// The deadline is kept, so a restart does not give the subagent its whole time again.
			let deadline = 0;
			await rt.commit(async (tx: any) => {
				const doc = await tx.doc(Records, `${runName}/${key}/deadline`, null);
				if (typeof doc.value !== "number") doc.value = rt.now() + budget.timeMs;
				deadline = doc.value;
				return undefined;
			}, c);
			const child = await rt.conversation(childId, c);
			let stopped: "time" | "cost" | undefined;
			let stop!: (reason: "time" | "cost") => void;
			const limit = new Promise<"limit">((resolve) => {
				stop = (reason) => {
					stopped ??= reason;
					resolve("limit");
				};
			});
			const follow = await followSpend(key, request, childId);
			const remaining = deadline - clock.now();
			const disarm = remaining <= 0 ? undefined : clock.setTimer(() => stop("time"), remaining, false);
			if (remaining <= 0) stop("time");
			let polling = false;
			const poll = setInterval(() => {
				if (polling) return;
				polling = true;
				costOf(childId)
					.then((cost) => {
						if (cost > budget.costUsd) stop("cost");
					})
					.catch(() => undefined)
					.finally(() => {
						polling = false;
					});
			}, COST_POLL_MS);
			try {
				if (stopped === undefined) {
					const ended = runSubagent(child, key, request, childId).then(
						() => "ended" as const,
						() => "ended" as const,
					);
					if ((await Promise.race([ended, limit])) === "limit") {
						await child.abort(c);
						await ended;
					}
				}
			} finally {
				disarm?.();
				clearInterval(poll);
				await follow.stop();
			}
			const value = await finish(key, request, childId);
			// A Spend limit of the Run, not the budget of this subagent, ended its round: the Run ends.
			const cut = follow.cut();
			if (cut && value === undefined) throw new SpendLimitReached(cut);
			const costUsd = await costOf(childId);
			if (stopped === undefined && costUsd > budget.costUsd) stopped = "cost";
			return { value: stopped ? undefined : value, ...(stopped && { stopped }), costUsd };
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
	model: RoleModel,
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
			cost: model.subscription ? null : u.cost.total,
			payer: model.paidBy.type === "personal" ? model.paidBy.login : null,
		});
	}
}

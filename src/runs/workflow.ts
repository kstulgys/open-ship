// The Durable workflows of Open Ship. A Review, a Steward session, an Approvals evaluation and each other Run are
// workflows: steps that get the Run context (agents, records, events, the Instance clock) and say what comes next. The
// Run host of the Instance program (src/program/runs.ts) carries out the steps on the pull request aggregate, and keeps
// each Run across a restart of its node.
import type { ModelRoleName } from "../instance-config/instance-config.ts";
import type { PaidBy } from "../models/models.ts";
import type { SpendAccount, SpendEntry, SpendStop } from "../spend/spend.ts";
import type { RunStop } from "./stops.ts";
import type { RunSummary, RunView, RunWatch } from "./views.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * The clock of the Instance. Tests give a clock they can move forward; the default is the system clock with
 * `setTimeout`. `setTimer` calls `callback` once, about `delayMs` later on this clock, and returns a function that
 * disarms it; `background` timers only free memory and must not keep the process alive.
 */
export interface Clock {
	now(): number;
	setTimer(callback: () => void, delayMs: number, background: boolean): (() => void) | undefined;
}

export const SYSTEM_CLOCK: Clock = {
	now: () => Date.now(),
	setTimer(callback, delayMs, background) {
		const timer = setTimeout(callback, Math.min(Math.max(delayMs, 0), 2 ** 31 - 1));
		if (background) timer.unref();
		return () => clearTimeout(timer);
	},
};

// ---------------------------------------------------------------------------------------------------------------
// Agent outputs and host tools

/**
 * The tool that a model calls to end its work and hand back its result. `parameters` is the JSON schema of the result.
 * The Instance program gives each agent its output tool by `name`.
 */
export interface AgentOutput<T> {
	readonly name: string;
	readonly description: string;
	readonly parameters: object;
	/** Type marker only. */
	readonly sample?: T;
}

/** Define the tool that an agent calls to hand back its result. */
export function defineAgentOutput<T extends Json>(spec: { readonly name: string; readonly description: string; readonly parameters: object }): AgentOutput<T> {
	return { name: spec.name, description: spec.description, parameters: spec.parameters };
}

export interface HostToolCall {
	/** The scope the Run gave this conversation's workspace. */
	readonly scope: Json;
	/** The descriptor of the Sandbox environment that the Run gave this conversation's workspace; `null` when it gave none. */
	readonly environment: Json;
	/** Replace the scope, for example after a push moved the head commit. */
	update(scope: Json): Promise<void>;
	/** The value of a record (see `DurableRuntime.readRecord`), or `null` when it was never written. */
	readRecord(key: string): Promise<Json>;
	/** Change the value of a record in one commit (see `RunContext.updateRecord`), and return the new value. */
	updateRecord(key: string, change: (value: Json) => Json): Promise<Json>;
}

/**
 * A tool that runs on the Instance, not in the Sandbox. A thrown error becomes an error result for the model. It is
 * not safe to replay: when a restart cuts a call off, the model gets an "interrupted" result and decides again, so
 * `execute` must be safe to call again with the same arguments.
 */
export interface HostTool {
	readonly name: string;
	readonly description: string;
	/** The JSON schema of the arguments. */
	readonly parameters: object;
	readonly execute: (args: never, call: HostToolCall) => Promise<string>;
}

/** Define a host tool. */
export function defineHostTool<A>(spec: {
	readonly name: string;
	readonly description: string;
	readonly parameters: object;
	execute(args: A, call: HostToolCall): Promise<string>;
}): HostTool {
	return { name: spec.name, description: spec.description, parameters: spec.parameters, execute: spec.execute as HostTool["execute"] };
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
	/** Host tools the model may call besides `output`. The Instance program runs each one through its host tool runner. */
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
// The Run host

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
			 * the name has ended, start another one, named `<name>/2` and so on; while one runs, start nothing.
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

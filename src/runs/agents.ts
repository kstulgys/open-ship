// The agents of a Run: what a saga activity asks a model session to do, the output tool that ends the session with its
// result, and the host tools that run on the Instance, not in the Sandbox.
import type { ModelRoleName } from "../instance-config/instance-config.ts";
import type { Json } from "../shared/json.ts";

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

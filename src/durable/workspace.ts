// Workspaces for model Runs that change code: the pi coding tools (read, write, edit, bash) bound to a Sandbox, and
// host tools that act for the model on the Instance side. Part of the Durable runtime module, so pi-durable and
// pi-env stay behind it.
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool, createEditTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { ExecTarget } from "../sandbox/sandbox.ts";
import { READ_TOOL } from "./checkout-tools.ts";
import type { Json } from "./durable.ts";
import { copyJson, Records } from "./records.ts";

/**
 * The Sandbox a conversation's coding tools work in, the descriptor of its Sandbox environment, and the data its host
 * tools read and update. A document from before the descriptor existed has no `environment`.
 */
export const WorkspaceDoc = defineDoc<{ sandboxId: string | null; environment?: Json; scope: Json }>({
	kind: "openship.workspace",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ sandboxId: null, environment: null, scope: null }),
	checkpointWhen: () => true,
});

/** The tools that only a Sandbox agent gets: write, edit and bash. */
export const SANDBOX_TOOLS: readonly ToolRegistration[] = [
	createWriteTool() as ToolRegistration,
	createEditTool() as ToolRegistration,
	createBashTool() as ToolRegistration,
];

/** read, write, edit and bash, on the conversation's Sandbox. `read` is the same tool that checkout agents get. */
export const CODING_TOOLS: readonly ToolRegistration[] = [READ_TOOL, ...SANDBOX_TOOLS];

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

/** A tool that runs on the Instance, not in the Sandbox. A thrown error becomes an error result for the model. */
export interface HostTool {
	readonly name: string;
	readonly tool: ToolRegistration;
	/** What the tool does, for a runtime that calls it with its own `HostToolCall` (the Instance program). */
	execute(args: unknown, call: HostToolCall): Promise<string>;
}

type ToolParameters = Parameters<typeof defineTool>[0]["parameters"];

/**
 * Define a host tool. It is not safe to replay: when a restart cuts a call off, the model gets an "interrupted" result
 * and decides again, so `execute` must be safe to call again with the same arguments.
 */
export function defineHostTool<A>(spec: {
	readonly name: string;
	readonly description: string;
	readonly parameters: ToolParameters;
	execute(args: A, call: HostToolCall): Promise<string>;
}): HostTool {
	const tool = defineTool({
		name: spec.name,
		description: spec.description,
		parameters: spec.parameters,
		executionMode: "sequential",
		async execute(args, api, c) {
			// A plain copy: the document object is only valid inside its commit.
			const { scope, environment } = await api.commit(async (tx) => {
				const doc = await tx.doc(WorkspaceDoc, api.conversationId);
				return { scope: copyJson(doc.scope), environment: copyJson(doc.environment ?? null) };
			}, c);
			const text = await spec.execute(args as A, {
				scope,
				environment,
				update: (next) =>
					api.commit(async (tx) => {
						(await tx.doc(WorkspaceDoc, api.conversationId)).scope = next;
					}, c),
				readRecord: (key) => api.commit(async (tx) => copyJson((await tx.doc(Records, key, null)).value), c),
				updateRecord: (key, change) =>
					api.commit(async (tx) => {
						const doc = await tx.doc(Records, key, null);
						doc.value = change(copyJson(doc.value));
						return copyJson(doc.value);
					}, c),
			});
			return { output: [{ type: "text", text }] };
		},
	});
	return { name: spec.name, tool: tool as ToolRegistration, execute: (args, call) => spec.execute(args as A, call) };
}

/**
 * The Harness `env` option: each tool call gets the ExecutionEnv of its conversation's Sandbox, with the Sandbox's
 * fixed environment in place of the Instance environment. `resolve` gets the Sandbox id and the descriptor of the
 * Sandbox environment from the workspace document (`null` when it has none).
 */
export function workspaceEnvs(resolve: (sandboxId: string, environment: Json) => Promise<ExecTarget | undefined>) {
	const envs = new Map<string, { env: ExecutionEnv; close(): void }>();
	return {
		async env(target: { conversationId: number; read: any }, c: Context): Promise<ExecutionEnv | undefined> {
			const doc = (await target.read.snapshot(WorkspaceDoc, target.conversationId, c)) as
				| { sandboxId: string | null; environment?: Json }
				| undefined;
			const id = doc?.sandboxId;
			if (!id) return undefined;
			const cached = envs.get(id);
			if (cached) return cached.env;
			const exec = await resolve(id, copyJson(doc.environment ?? null));
			if (!exec) return undefined;
			const made = build(exec);
			envs.set(id, made);
			return made.env;
		},
		release(sandboxId: string): void {
			envs.get(sandboxId)?.close();
			envs.delete(sandboxId);
		},
		closeAll(): void {
			for (const e of envs.values()) e.close();
			envs.clear();
		},
	};
}

/** The ExecutionEnv of the coding tools in a Sandbox, with the fixed environment of the Sandbox. `close` ends its connection. */
export function executionEnv(target: ExecTarget): { env: ExecutionEnv; close(): void } {
	return build(target);
}

function build(target: ExecTarget): { env: ExecutionEnv; close(): void } {
	if (target.kind === "host") {
		return { env: fixedEnvironment(new NodeExecutionEnv({ cwd: target.cwd }), target.env), close() {} };
	}
	const connection = new Connection({ command: target.command });
	const env = new RemoteExecutionEnv({ connection, id: target.id, cwd: target.cwd });
	return { env: fixedEnvironment(env, target.env), close: () => connection.close() };
}

/**
 * Every command gets exactly `env`: nothing of the Instance process environment is inherited. Every other method runs
 * on `base` itself, because `RemoteExecutionEnv` keeps private fields that a method called on another object cannot read.
 */
function fixedEnvironment(base: ExecutionEnv, env: Readonly<Record<string, string>>): ExecutionEnv {
	const exec: ExecutionEnv["exec"] = (command, options, c) =>
		base.exec(command, { ...options, inheritEnv: false, env: { ...env, ...options?.env } }, c);
	return new Proxy(base, {
		get(target, key) {
			if (key === "exec") return exec;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

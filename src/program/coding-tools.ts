// The pi coding tools of a Steward round (read, write, edit and bash), bound to the round's Sandbox. The Pi harness of
// the Steward session runs them, as @alchemy.run/pi runs its own coding tools. Each command in the Sandbox gets the
// fixed environment of the Sandbox, and nothing of the Instance process environment.
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createBashTool, createEditTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { ExecTarget } from "../sandbox/sandbox.ts";
import { READ_TOOL } from "./checkout-tools.ts";

/** The tools that only a Sandbox agent gets: write, edit and bash. */
export const SANDBOX_TOOLS: readonly ToolRegistration[] = [
	createWriteTool() as ToolRegistration,
	createEditTool() as ToolRegistration,
	createBashTool() as ToolRegistration,
];

/** read, write, edit and bash, on the conversation's Sandbox. `read` is the same tool that checkout agents get. */
export const CODING_TOOLS: readonly ToolRegistration[] = [READ_TOOL, ...SANDBOX_TOOLS];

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

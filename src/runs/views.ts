// The Runs as the dashboard shows them: a summary of each Run, and the live view of its agents.
import type { PaidBy } from "../models/models.ts";
import type { SpendAgent } from "../spend/spend.ts";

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

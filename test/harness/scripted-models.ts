import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type FauxProviderHandle,
	type JsonObject,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";

/** A tool result as the model saw it. */
export interface ToolResultSeen {
	readonly toolName: string;
	readonly isError: boolean;
	readonly text: string;
}

/** A Finding as a Lens reports it to Open Ship. */
export type ScriptedFinding = {
	readonly path: string;
	readonly line: number;
	readonly body: string;
};

/**
 * Scripted model replies for one Model role, on the pi-ai faux provider. Each role gets its own provider, so
 * parallel requests of different roles do not take each other's replies.
 */
export class ScriptedRole {
	readonly provider: string;
	readonly faux: FauxProviderHandle;

	constructor(provider: string) {
		this.provider = provider;
		this.faux = fauxProvider({ provider, models: [{ id: "scripted" }] });
	}

	get modelId(): string {
		return "scripted";
	}

	/** Number of model requests this role received. */
	get calls(): number {
		return this.faux.state.callCount;
	}

	get pending(): number {
		return this.faux.getPendingResponseCount();
	}

	reply(...steps: FauxResponseStep[]): void {
		this.faux.appendResponses(steps);
	}

	/** The next request answers with one tool call. */
	replyWithToolCall(name: string, args: JsonObject): void {
		this.reply(fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }));
	}

	/**
	 * The next request answers with one tool call, and `seen` gets the text of the tool result that the model saw last
	 * (the result of the previous call).
	 */
	replyWithToolCallAfter(seen: (lastToolResult: ToolResultSeen) => void, name: string, args: JsonObject): void {
		this.reply((context) => {
			const last = [...context.messages].reverse().find((m) => m.role === "toolResult");
			if (last && last.role === "toolResult") {
				seen({
					toolName: last.toolName,
					isError: last.isError,
					text: last.content.map((c) => (c.type === "text" ? c.text : "")).join(""),
				});
			}
			return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
		});
	}

	/** The next request ends by reporting these Findings. */
	replyWithFindings(findings: readonly ScriptedFinding[]): void {
		this.reply(fauxAssistantMessage([fauxToolCall("submit_findings", { findings })], { stopReason: "toolUse" }));
	}

	/**
	 * The next request waits until `release()` (or until the request is aborted, as when the Instance stops).
	 * `reached` resolves when the request arrives.
	 */
	hold(): { reached: Promise<void>; release: (findings: readonly ScriptedFinding[]) => void } {
		let reached!: () => void;
		let release!: (findings: readonly ScriptedFinding[]) => void;
		const reachedPromise = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const released = new Promise<readonly ScriptedFinding[]>((resolve) => {
			release = resolve;
		});
		this.reply(async (_context, options) => {
			reached();
			const findings = await new Promise<readonly ScriptedFinding[]>((resolve, reject) => {
				released.then(resolve);
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			return fauxAssistantMessage([fauxToolCall("submit_findings", { findings })], { stopReason: "toolUse" });
		});
		return { reached: reachedPromise, release };
	}
}

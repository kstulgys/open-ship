import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type AssistantMessage,
	type FauxProviderHandle,
	type FauxResponseFactory,
	type FauxResponseStep,
	type JsonObject,
} from "@earendil-works/pi-ai";

export type ScriptedSeverity = "important" | "nit" | "pre_existing";

/** A tool result as the model saw it. */
export interface ToolResultSeen {
	readonly toolName: string;
	readonly isError: boolean;
	readonly text: string;
}

/** A Finding as a Lens reports it to Open Ship. The severity defaults to important. */
export type ScriptedFinding = {
	readonly path: string;
	readonly line: number;
	readonly body: string;
	readonly severity?: ScriptedSeverity;
};

/** What a verifier answers about one Candidate finding. */
export type ScriptedVerdict =
	| "confirmed"
	| "disproved"
	| { readonly verdict: "confirmed" | "disproved"; readonly severity?: ScriptedSeverity; readonly reason?: string };

/** The Candidate finding that a verifier request asks about, as the verifier prompt states it. */
export type ScriptedCandidate = {
	readonly path: string;
	readonly line: number;
	readonly severity: ScriptedSeverity;
	readonly body: string;
};

export type ScriptedContext = Parameters<FauxResponseFactory>[0];

/** The model reply that reports these Findings through the Lens output tool. */
export function findingsMessage(findings: readonly ScriptedFinding[]): AssistantMessage {
	const withSeverity = findings.map((f) => ({ ...f, severity: f.severity ?? "important" }));
	return fauxAssistantMessage([fauxToolCall("submit_findings", { findings: withSeverity })], { stopReason: "toolUse" });
}

/** The model reply that reports a verdict through the verifier output tool. */
export function verdictMessage(candidate: ScriptedCandidate, verdict: ScriptedVerdict): AssistantMessage {
	const full = typeof verdict === "string" ? { verdict } : verdict;
	return fauxAssistantMessage(
		[
			fauxToolCall("submit_verdict", {
				verdict: full.verdict,
				severity: full.severity ?? candidate.severity,
				reason: full.reason ?? "Scripted verdict.",
			}),
		],
		{ stopReason: "toolUse" },
	);
}

/** All system text a request carries: base instructions and prompt sections. */
export function systemText(context: ScriptedContext): string {
	const parts: string[] = [];
	for (const message of context.messages) {
		if (message.role !== "system") continue;
		parts.push(typeof message.content === "string" ? message.content : message.content.map((c) => c.text).join("\n"));
		for (const section of Object.values(message.sections ?? {})) if (section) parts.push(section);
	}
	return parts.join("\n");
}

/** Names of the tools the model may call in this request. */
export function toolNames(context: ScriptedContext): string[] {
	const names = new Set<string>();
	for (const message of context.messages) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) names.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) names.delete(typeof tool === "string" ? tool : tool.name);
	}
	return [...names].sort();
}

/** The text of every user message, joined. */
export function userText(context: ScriptedContext): string {
	return context.messages
		.filter((m) => m.role === "user")
		.map((m) => (typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join("")))
		.join("\n");
}

/** Every tool result the request carries, in order. */
export function toolResults(context: ScriptedContext): { toolName: string; text: string; isError: boolean }[] {
	return context.messages
		.filter((m) => m.role === "toolResult")
		.map((m) => ({
			toolName: m.toolName,
			text: m.content.map((c) => ("text" in c ? c.text : "")).join(""),
			isError: m.isError,
		}));
}

/** The Lens name a Lens request states in its instructions ("Lens: <name>"). */
export function lensName(context: ScriptedContext): string | undefined {
	return /Lens: ([\w-]+)/.exec(systemText(context))?.[1];
}

/** The Candidate finding a verifier request asks about: the first JSON block of the prompt. */
export function candidateOf(context: ScriptedContext): ScriptedCandidate {
	const match = /```json\n([\s\S]*?)\n```/.exec(userText(context));
	if (!match) throw new Error("The verifier prompt has no JSON block");
	return JSON.parse(match[1]!) as ScriptedCandidate;
}

/**
 * Scripted model replies for one Model role, on the pi-ai faux provider. Each role gets its own provider, so
 * parallel requests of different roles do not take each other's replies. Queued replies answer requests in arrival
 * order; a request that finds the queue empty gets the fallback reply.
 */
export class ScriptedRole {
	readonly provider: string;
	readonly faux: FauxProviderHandle;
	readonly #steps: FauxResponseStep[] = [];
	#fallback: FauxResponseFactory | undefined;
	#calls = 0;

	constructor(provider: string) {
		this.provider = provider;
		this.faux = fauxProvider({ provider, models: [{ id: "scripted" }] });
		// One step always stays queued on the faux provider and hands each request to this role's own queue.
		const dispatch: FauxResponseFactory = (context, options, state, model) => {
			this.faux.appendResponses([dispatch]);
			this.#calls++;
			const step = this.#steps.shift() ?? this.#fallback;
			if (step === undefined) {
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: `No scripted reply for ${provider}` });
			}
			return typeof step === "function" ? step(context, options, state, model) : step;
		};
		this.faux.appendResponses([dispatch]);
	}

	get modelId(): string {
		return "scripted";
	}

	/** Number of model requests this role received. */
	get calls(): number {
		return this.#calls;
	}

	/** Number of queued replies not used yet. */
	get pending(): number {
		return this.#steps.length;
	}

	reply(...steps: FauxResponseStep[]): void {
		this.#steps.push(...steps);
	}

	/** Answer each request that finds no queued reply. `undefined` removes the fallback. */
	fallback(step: FauxResponseFactory | undefined): void {
		this.#fallback = step;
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
		this.reply(findingsMessage(findings));
	}

	/**
	 * Each Lens request that finds no queued reply reports the Findings listed for its Lens (none for a Lens not
	 * listed). Returns the names of the Lenses that asked, in arrival order.
	 */
	findingsByLens(byLens: Readonly<Record<string, readonly ScriptedFinding[]>>): string[] {
		const asked: string[] = [];
		this.fallback((context) => {
			const name = lensName(context) ?? "(none)";
			asked.push(name);
			return findingsMessage(byLens[name] ?? []);
		});
		return asked;
	}

	/**
	 * Each verifier request that finds no queued reply gets the verdict `judge` gives. Returns the Candidate findings
	 * that were asked about, in arrival order.
	 */
	judge(judge: (candidate: ScriptedCandidate) => ScriptedVerdict): ScriptedCandidate[] {
		const asked: ScriptedCandidate[] = [];
		this.fallback((context) => {
			const candidate = candidateOf(context);
			asked.push(candidate);
			return verdictMessage(candidate, judge(candidate));
		});
		return asked;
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
			return findingsMessage(findings);
		});
		return { reached: reachedPromise, release };
	}

	/** The next request waits until it is aborted, as when the Instance stops. `reached` resolves when it arrives. */
	hang(): { reached: Promise<void> } {
		let reached!: () => void;
		const reachedPromise = new Promise<void>((resolve) => {
			reached = resolve;
		});
		this.reply(async (_context, options) => {
			reached();
			return new Promise<AssistantMessage>((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		});
		return { reached: reachedPromise };
	}
}

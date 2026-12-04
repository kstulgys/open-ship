import {
	type AuthInteraction,
	calculateCost,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type AssistantMessage,
	type FauxModelDefinition,
	type FauxProviderHandle,
	type FauxResponseFactory,
	type FauxResponseStep,
	type JsonObject,
	type OAuthCredential,
	type Provider,
	type Usage,
} from "@earendil-works/pi-ai";

/** Prices in US dollars per million tokens, as pi-ai model catalogs give them. */
export interface ScriptedPrices {
	readonly input: number;
	readonly output: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
}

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
	| {
			readonly verdict: "confirmed" | "disproved";
			readonly severity?: ScriptedSeverity;
			readonly reason?: string;
			/** The number of a nearby Candidate finding that describes the same problem. */
			readonly sameAs?: number;
	  };

/** The Candidate finding that a verifier request asks about, as the verifier prompt states it. */
export type ScriptedCandidate = {
	readonly path: string;
	readonly line: number;
	readonly severity: ScriptedSeverity;
	readonly body: string;
};

export type ScriptedContext = Parameters<FauxResponseFactory>[0];

/** What the follow-up of an earlier Finding answers: the push fixed it, a reply or the code disproved it, or it is open. */
export type ScriptedFollowUp = "fixed" | "disproved" | "open";

/** An earlier Finding that a follow-up request asks about, as the follow-up prompt states it. */
export type ScriptedEarlierFinding = { readonly path: string; readonly line: number; readonly body: string };

/** The model reply that reports a follow-up status through the follow-up output tool. */
export function followUpMessage(status: ScriptedFollowUp, reason = "Scripted follow-up."): AssistantMessage {
	return fauxAssistantMessage([fauxToolCall("submit_follow_up", { status, reason })], { stopReason: "toolUse" });
}

/** True for a request that follows up an earlier Finding (it may call `submit_follow_up`). */
export function isFollowUp(context: ScriptedContext): boolean {
	return toolNames(context).includes("submit_follow_up");
}

/** The earlier Finding a follow-up request asks about: the first JSON block of the prompt. */
export function earlierFindingOf(context: ScriptedContext): ScriptedEarlierFinding {
	const match = /```json\n([\s\S]*?)\n```/.exec(userText(context));
	if (!match) throw new Error("The follow-up prompt has no JSON block");
	return JSON.parse(match[1]!) as ScriptedEarlierFinding;
}

/** The model reply that answers a Classifier through its output tool: one value for each output. */
export function classificationMessage(answers: Readonly<Record<string, string | number>>): AssistantMessage {
	const list = Object.entries(answers).map(([output, value]) => ({ output, value: String(value) }));
	return fauxAssistantMessage([fauxToolCall("submit_classification", { answers: list })], { stopReason: "toolUse" });
}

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
				...(typeof verdict !== "string" && verdict.sameAs !== undefined && { same_as: verdict.sameAs }),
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

/** A nearby Candidate finding of another Lens that a verifier prompt lists, with the number a verdict names it by. */
export type ScriptedNearby = ScriptedCandidate & { readonly number: number };

/** The nearby Candidate findings a verifier request lists: the second JSON block of the prompt; none without one. */
export function nearbyOf(context: ScriptedContext): ScriptedNearby[] {
	const blocks = [...userText(context).matchAll(/```json\n([\s\S]*?)\n```/g)];
	return blocks[1] ? (JSON.parse(blocks[1][1]!) as ScriptedNearby[]) : [];
}

/**
 * Scripted model replies for one Model role, on the pi-ai faux provider. Each role gets its own provider, so
 * parallel requests of different roles do not take each other's replies. Queued replies answer requests in arrival
 * order; a request that finds the queue empty gets the fallback reply.
 */
export class ScriptedRole {
	readonly provider: string;
	readonly faux: FauxProviderHandle;
	/** The pi-ai provider that tests register with the Instance. */
	readonly piProvider: Provider;
	/**
	 * Prices of the scripted model. With prices, each reply reports its cost the way a real pi-ai provider does
	 * (tokens times the price); without them, the cost is 0.
	 */
	prices: ScriptedPrices | undefined;
	/** The usage that each reply reported (tokens and cost), in order. */
	readonly usages: Usage[] = [];
	readonly #steps: FauxResponseStep[] = [];
	#fallback: FauxResponseFactory | undefined;
	/** Follow-up requests of earlier Findings have their own queue and fallback. */
	readonly #followUpSteps: FauxResponseStep[] = [];
	#followUpFallback: FauxResponseFactory | undefined;
	#calls = 0;
	/** Set by a `holdStream` reply when its request arrives; the stream of that reply stops after its first text. */
	#streamHold: { reached: () => void; released: Promise<void> } | undefined;

	/** `cost`: the model's prices in US dollars per million tokens; default free. `models`: model IDs besides `scripted`. */
	constructor(provider: string, options: { readonly cost?: FauxModelDefinition["cost"]; readonly models?: readonly string[] } = {}) {
		this.provider = provider;
		const ids = ["scripted", ...(options.models ?? [])];
		this.faux = fauxProvider({ provider, models: ids.map((id) => ({ id, ...(options.cost && { cost: options.cost }) })) });
		this.piProvider = this.faux.provider;
		// Steps stay queued on the faux provider and hand each request to this role's own queue. The faux provider takes a
		// step when a request starts and runs it later, so requests that start at once (the Lenses of one Review) each need
		// a step of their own.
		const dispatch: FauxResponseFactory = (context, options, state, model) => {
			this.faux.appendResponses([dispatch]);
			this.#calls++;
			const step = isFollowUp(context)
				? (this.#followUpSteps.shift() ?? this.#followUpFallback)
				: (this.#steps.shift() ?? this.#fallback);
			if (step === undefined) {
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: `No scripted reply for ${provider}` });
			}
			return typeof step === "function" ? step(context, options, state, model) : step;
		};
		this.faux.appendResponses(Array.from({ length: 32 }, () => dispatch));
		const base = this.faux.provider;
		this.piProvider = {
			...base,
			stream: (model, context, options) => this.#report(base.stream(model, context, options), options?.signal),
			streamSimple: (model, context, options) => this.#report(base.streamSimple(model, context, options), options?.signal),
		};
	}

	/** Forward a reply, after its usage gets the cost of `prices` and is added to `usages`. */
	#report<S extends ReturnType<Provider["stream"]>>(inner: S, signal?: AbortSignal): S {
		const outer = createAssistantMessageEventStream();
		const report = (usage: Usage) => {
			if (this.prices) {
				const { input, output, cacheRead = 0, cacheWrite = 0 } = this.prices;
				calculateCost({ cost: { input, output, cacheRead, cacheWrite } } as Parameters<typeof calculateCost>[0], usage);
			}
			this.usages.push(structuredClone(usage));
		};
		(async () => {
			let held = false;
			for await (const event of inner) {
				if (event.type === "done") report(event.message.usage);
				else if (event.type === "error") report(event.error.usage);
				outer.push(event);
				if (!held && event.type === "text_delta" && this.#streamHold) {
					held = true;
					const hold = this.#streamHold;
					this.#streamHold = undefined;
					hold.reached();
					await Promise.race([hold.released, abortedOf(signal)]);
				}
			}
			outer.end(await inner.result());
		})().catch((error: unknown) => outer.end(fauxAssistantMessage("", { stopReason: "error", errorMessage: String(error) })));
		return outer as unknown as S;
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

	/** Answer each follow-up request that finds no queued follow-up reply. `undefined` removes the fallback. */
	followUpFallback(step: FauxResponseFactory | undefined): void {
		this.#followUpFallback = step;
	}

	/** The next follow-up request answers with this status. */
	replyToFollowUp(status: ScriptedFollowUp): void {
		this.#followUpSteps.push(followUpMessage(status));
	}

	/**
	 * Each follow-up request that finds no queued reply gets the status `judge` gives, from the earlier Finding and the
	 * whole prompt text (which carries the replies). Returns the earlier Findings that were asked about, in order.
	 */
	followUps(judge: (earlier: ScriptedEarlierFinding, text: string) => ScriptedFollowUp): ScriptedEarlierFinding[] {
		const asked: ScriptedEarlierFinding[] = [];
		this.followUpFallback((context) => {
			const earlier = earlierFindingOf(context);
			asked.push(earlier);
			return followUpMessage(judge(earlier, userText(context)));
		});
		return asked;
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

	/** The next request answers a Classifier with these output values. */
	replyWithClassification(answers: Readonly<Record<string, string | number>>): void {
		this.reply(classificationMessage(answers));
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
	 * Each verifier request that finds no queued reply gets the verdict `judge` gives, from the Candidate finding and the
	 * nearby Candidate findings of other Lenses that the prompt lists. Returns the Candidate findings that were asked
	 * about, in arrival order.
	 */
	judge(judge: (candidate: ScriptedCandidate, nearby: ScriptedNearby[]) => ScriptedVerdict): ScriptedCandidate[] {
		const asked: ScriptedCandidate[] = [];
		this.fallback((context) => {
			const candidate = candidateOf(context);
			asked.push(candidate);
			return verdictMessage(candidate, judge(candidate, nearbyOf(context)));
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

	/**
	 * The next request streams `text`, then reports `findings`. The stream stops after its first piece of text until
	 * `release()` (or until the request is aborted, as when the Instance stops); `reached` resolves at that point.
	 */
	holdStream(text: string, findings: readonly ScriptedFinding[] = []): { reached: Promise<void>; release: () => void } {
		let reached!: () => void;
		let release!: () => void;
		const reachedPromise = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.reply(() => {
			this.#streamHold = { reached, released };
			const withSeverity = findings.map((f) => ({ ...f, severity: f.severity ?? "important" }));
			// Two text blocks, so the stream holds after the first one even when a block streams as one piece.
			const cut = Math.max(1, Math.floor(text.length / 3));
			const blocks = [fauxText(text.slice(0, cut)), fauxText(text.slice(cut))];
			return fauxAssistantMessage([...blocks, fauxToolCall("submit_findings", { findings: withSeverity })], {
				stopReason: "toolUse",
			});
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

/**
 * A scripted model behind a Subscription sign-in: a pi-ai provider with an OAuth flow. Login asks for a pasted code;
 * the access token is `access-<code>`. Refresh returns `access-refreshed-<n>`. Each request records the token it was
 * sent with, and the model it went to. It has two models: `scripted` and `scripted-pro`.
 */
export class ScriptedSubscription extends ScriptedRole {
	/** How long a fresh token from login lives, in ms. Negative: login returns a token that has already expired. */
	signInLifetimeMs = 3_600_000;
	/** A refresh waits this long, so two Runs can reach it at the same time. */
	refreshDelayMs = 50;
	/** When set, a refresh fails with this message. */
	refreshError: string | undefined;
	refreshes = 0;
	/** The access token of each model request, in order. */
	readonly accessTokens: (string | undefined)[] = [];
	/** The model ID of each model request, in order. */
	readonly modelIds: string[] = [];
	/** The device ID that the Instance sent at each login, in order. */
	readonly deviceIds: (string | undefined)[] = [];
	/**
	 * How `login` signs in. `paste-code`: it shows a URL and asks for the code to paste. `device-code`: it shows a
	 * device code and waits until the test calls `approveDevice` or `denyDevice`, or the flow is cancelled.
	 */
	signInFlow: "paste-code" | "device-code" = "paste-code";
	/** The device-code logins that wait for the provider, oldest first. */
	readonly #devices: { resolve: (code: string) => void; reject: (error: Error) => void }[] = [];
	#deviceCodes = 0;

	constructor(provider: string) {
		super(provider, { models: ["scripted-pro"] });
		const base = this.piProvider;
		const record = (model: { id: string }, options: { apiKey?: string } | undefined) => {
			this.accessTokens.push(options?.apiKey);
			this.modelIds.push(model.id);
		};
		const subscription = this;
		(this as { piProvider: Provider }).piProvider = {
			...base,
			auth: {
				oauth: {
					name: `${provider} (subscription)`,
					isSubscription: true,
					async login(interaction, options) {
						subscription.deviceIds.push(options?.getDeviceId?.());
						let code: string;
						if (subscription.signInFlow === "device-code") {
							const userCode = `CODE-${++subscription.#deviceCodes}`;
							interaction.notify({ type: "device_code", userCode, verificationUri: `https://login.example/${provider}/device`, expiresInSeconds: 900 });
							code = await subscription.#device(interaction.signal);
						} else {
							interaction.notify({ type: "auth_url", url: `https://login.example/${provider}` });
							code = await interaction.prompt({ type: "manual_code", message: "Paste the code" });
						}
						return {
							type: "oauth",
							access: `access-${code}`,
							refresh: `refresh-${code}`,
							expires: Date.now() + subscription.signInLifetimeMs,
						};
					},
					async refresh(credential: OAuthCredential): Promise<OAuthCredential> {
						await new Promise((resolve) => setTimeout(resolve, subscription.refreshDelayMs));
						if (subscription.refreshError) throw new Error(subscription.refreshError);
						const n = ++subscription.refreshes;
						return { ...credential, access: `access-refreshed-${n}`, refresh: `refresh-${n}`, expires: Date.now() + 3_600_000 };
					},
					async toAuth(credential) {
						return { apiKey: credential.access };
					},
				},
			},
			stream: (model, context, options) => {
				record(model, options);
				return base.stream(model, context, options);
			},
			streamSimple: (model, context, options) => {
				record(model, options);
				return base.streamSimple(model, context, options);
			},
		};
	}

	/** How many device-code logins wait for the provider. */
	get devicesWaiting(): number {
		return this.#devices.length;
	}

	/** The provider approves the oldest waiting device code: the login gets the token `access-<code>`. */
	approveDevice(code: string): void {
		this.#nextDevice().resolve(code);
	}

	/** The provider refuses the oldest waiting device code: the login fails with `message`. */
	denyDevice(message: string): void {
		this.#nextDevice().reject(new Error(message));
	}

	#nextDevice(): { resolve: (code: string) => void; reject: (error: Error) => void } {
		const device = this.#devices.shift();
		if (!device) throw new Error(`No device-code login of ${this.provider} waits`);
		return device;
	}

	#device(signal: AbortSignal | undefined): Promise<string> {
		return new Promise((resolve, reject) => {
			const device = { resolve, reject };
			this.#devices.push(device);
			signal?.addEventListener(
				"abort",
				() => {
					const index = this.#devices.indexOf(device);
					if (index >= 0) this.#devices.splice(index, 1);
					reject(new Error("Login cancelled"));
				},
				{ once: true },
			);
		});
	}
}

/** Resolves when `signal` aborts; never without a signal. */
function abortedOf(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) resolve();
		else signal?.addEventListener("abort", () => resolve(), { once: true });
	});
}

/** A login interaction that answers every prompt: the first option of a select, `code` for anything typed. */
export function scriptedInteraction(code: string): AuthInteraction & { readonly urls: string[] } {
	const urls: string[] = [];
	return {
		urls,
		async prompt(prompt) {
			return prompt.type === "select" ? prompt.options[0]!.id : code;
		},
		notify(event) {
			if (event.type === "auth_url") urls.push(event.url);
		},
	};
}

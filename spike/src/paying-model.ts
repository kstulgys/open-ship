// A Model role as an Effect AI LanguageModel that picks the Credential for each model call.
// The call itself goes through pi-ai, so a Subscription sign-in keeps pi-ai's OAuth handling
// (the Bearer header and the Claude Code identity headers for an Anthropic OAuth token).
import {
	InMemoryCredentialStore,
	type AssistantMessage,
	type Message,
	type Model,
	type Api,
	type Provider,
	type Tool as PiTool,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { AiError, LanguageModel, Tool as AiTool, type Prompt, type Response } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

/** The Credential that pays for one model call: a pi-ai provider id and a label for the Spend record. */
export interface CredentialChoice {
	readonly provider: string;
	readonly label: string;
}

/** Picks the Credential for each model call of a session, from its Payer and the Instance config. */
export class CredentialPicker extends Context.Service<
	CredentialPicker,
	{ readonly pick: (session: string | undefined) => Effect.Effect<CredentialChoice> }
>()("Spike/CredentialPicker") {}

/** The text that marks a 402 refusal. pi-durable does not try a "billing" error again. */
export const PAYMENT_REFUSED = "402 Payment Required (billing)";

/**
 * The session this LanguageModel was built for. On Rivet each session is its own Durable Object, and the Layer is
 * built inside it: the object's name is `<Process>Process/<session key>`. In memory all sessions share one build.
 */
const sessionKey = Effect.gen(function* () {
	const state = yield* Effect.serviceOption(Context.Service<{ readonly id: { readonly name: string } }>("Rivet.DurableObjectState"));
	return Option.match(state, {
		onNone: () => undefined,
		onSome: (s) => s.id.name.slice(s.id.name.indexOf("/") + 1),
	});
});

const personalProvider = (base: Provider, id: string): Provider => {
	const tagged = <T extends { provider: string }>(model: T): T => ({ ...model, provider: id });
	const own = <T extends { provider: string }>(model: T): T => ({ ...model, provider: base.id });
	return {
		...base,
		id,
		getModels: () => base.getModels().map(tagged),
		stream: (model, context, options) => base.stream(own(model), context, options),
		streamSimple: (model, context, options) => base.streamSimple(own(model), context, options),
	} as Provider;
};

/** The pi-ai messages and tools of an Effect prompt. */
const piContext = (prompt: Prompt.Prompt, tools: ReadonlyArray<AiTool.Any>) => {
	const messages: Message[] = [];
	let systemPrompt = "";
	const now = Date.now();
	for (const message of prompt.content) {
		switch (message.role) {
			case "system":
				systemPrompt += (systemPrompt ? "\n\n" : "") + message.content;
				break;
			case "user":
				messages.push({
					role: "user",
					content: message.content.flatMap((p) => (p.type === "text" ? [{ type: "text" as const, text: p.text }] : [])),
					timestamp: now,
				});
				break;
			case "assistant":
				messages.push({
					role: "assistant",
					content: message.content.flatMap((p) =>
						p.type === "text"
							? [{ type: "text" as const, text: p.text }]
							: p.type === "tool-call"
								? [{ type: "toolCall" as const, id: p.id, name: p.name, arguments: p.params as never }]
								: [],
					),
					api: "anthropic-messages",
					provider: "anthropic",
					model: "replay",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: now,
				} as AssistantMessage);
				break;
			case "tool":
				for (const p of message.content) {
					if (p.type !== "tool-result") continue;
					messages.push({
						role: "toolResult",
						toolCallId: p.id,
						toolName: p.name,
						content: [{ type: "text", text: typeof p.result === "string" ? p.result : JSON.stringify(p.result) }],
						isError: p.isFailure,
						timestamp: now,
					} as Message);
				}
				break;
		}
	}
	const piTools: PiTool[] = tools.map((tool) => ({
		name: tool.name,
		description: tool.description ?? "",
		parameters: AiTool.getJsonSchema(tool) as object,
	}));
	return { systemPrompt, messages, tools: piTools };
};

/** Effect stream parts from one finished pi-ai answer. */
const partsOf = (answer: AssistantMessage): Response.StreamPartEncoded[] => {
	const parts: Response.StreamPartEncoded[] = [];
	answer.content.forEach((c, i) => {
		if (c.type === "text") {
			parts.push({ type: "text-start", id: String(i) } as never, { type: "text-delta", id: String(i), delta: c.text } as never, { type: "text-end", id: String(i) } as never);
		} else if (c.type === "toolCall") {
			parts.push({ type: "tool-call", id: c.id, name: c.name, params: c.arguments, providerExecuted: false } as never);
		}
	});
	parts.push({
		type: "finish",
		reason: answer.stopReason === "toolUse" ? "tool-calls" : answer.stopReason === "length" ? "length" : "stop",
		usage: { inputTokens: { total: answer.usage.input, uncached: undefined, cacheRead: answer.usage.cacheRead, cacheWrite: answer.usage.cacheWrite }, outputTokens: { total: answer.usage.output, text: undefined, reasoning: undefined } },
		response: undefined,
	} as never);
	return parts;
};

const refusalOf = (answer: AssistantMessage) => {
	const statuses = (answer.diagnostics ?? []).map((d: any) => d?.details?.status);
	return statuses.includes(402) || /\b402\b|payment.required|billing/i.test(answer.errorMessage ?? "");
};

export interface PayingModelOptions {
	/** Where the fake provider listens. A real Instance leaves the provider's own URL. */
	readonly baseUrl: string;
	/** Fake secrets only. pi-ai reads each from its credential store at call time. */
	readonly instanceApiKey: string;
	readonly personal: Readonly<Record<string, { readonly access: string; readonly refresh: string; readonly expires: number }>>;
	/** Every call made, for the check. */
	readonly calls: Array<{ session: string | undefined; credential: string }>;
	/** Runs when a provider refuses a call with 402: where a real Instance sends a Domain command. */
	readonly onRefusal?: (session: string | undefined, credential: string) => Effect.Effect<void>;
}

/** The LanguageModel Layer: built once per session instance on Rivet, once per process in memory. */
export const payingLanguageModel = (options: PayingModelOptions) =>
	Layer.effect(
		LanguageModel.LanguageModel,
		Effect.gen(function* () {
			const picker = yield* CredentialPicker;
			const session = yield* sessionKey;
			const store = new InMemoryCredentialStore();
			yield* Effect.promise(() => store.modify("anthropic", async () => ({ type: "api_key", key: options.instanceApiKey })));
			for (const [login, oauth] of Object.entries(options.personal)) {
				yield* Effect.promise(() => store.modify(`anthropic~${login}`, async () => ({ type: "oauth", ...oauth })));
			}
			const collection = builtinModels({ credentials: store, identity: { attribution: null } } as never);
			for (const login of Object.keys(options.personal)) {
				collection.setProvider(personalProvider(collection.getProvider("anthropic")!, `anthropic~${login}`));
			}
			const modelFor = (provider: string): Model<Api> => {
				const base = collection.getProvider(provider)!.getModels()[0]!;
				return { ...base, baseUrl: options.baseUrl } as Model<Api>;
			};
			const call = (providerOptions: LanguageModel.ProviderOptions) =>
				Effect.gen(function* () {
					const choice = yield* picker.pick(session);
					options.calls.push({ session, credential: choice.label });
					const context = piContext(providerOptions.prompt, providerOptions.tools);
					const answer = yield* Effect.promise(() => collection.complete(modelFor(choice.provider), context as never));
					if (answer.stopReason === "error" || answer.stopReason === "aborted") {
						const refused = refusalOf(answer);
						if (refused && options.onRefusal) yield* options.onRefusal(session, choice.label);
						return yield* Effect.fail(
							new AiError.AiError({
								module: "OpenShip",
								method: "streamText",
								reason: new AiError.UnknownError({
									description: refused
										? `${PAYMENT_REFUSED}: ${choice.label}: ${answer.errorMessage ?? ""}`
										: `Model error: ${answer.errorMessage ?? "unknown"}`,
								}),
							}),
						);
					}
					return partsOf(answer);
				});
			return yield* LanguageModel.make({
				generateText: (o) => call(o) as never,
				streamText: (o) => Stream.unwrap(Effect.map(call(o), (parts) => Stream.fromIterable(parts))) as never,
			});
		}),
	);

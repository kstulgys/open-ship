// The agents of a Review on the Pi harness. Each Lens, the verifier and the follow-up of an earlier Finding is an
// AI.Process, and the verifier and the follow-up each have a Deep form that runs on the deep_verifier role. A session
// reads the read-only checkout of the head commit with read, grep, find and ls, and ends by calling its output tool,
// as a subagent of the old runtime does.
import * as AI from "@alchemy.run/ai";
import { MentionTypeId } from "@alchemy.run/ai/Process";
import * as Pi from "@alchemy.run/pi";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { LanguageModel, Tool as AiTool, type Prompt } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { CHECKOUT_TOOLS, checkoutEnv } from "../durable/checkout-tools.ts";
import type { ModelRoleName } from "../instance-config/instance-config.ts";
import { isPaymentRefusal, modelErrorText, paymentRefusalText } from "../models/models.ts";
import type { SpendStop } from "../spend/spend.ts";
import { SEVERITIES } from "../review/findings.ts";
import { FOLLOW_UP_INSTRUCTIONS, type LensName, lensInstructions, VERIFIER_INSTRUCTIONS } from "../review/lenses.ts";
import { type InstanceId, instanceOfKey, objectKey } from "./instance-id.ts";

/**
 * The name of the object that hosts a session: the session key, `<Instance id>/...`. The in-memory object host gives
 * it. On Rivet, the Durable Object state names the object `<binding>/<session key>`.
 */
export class ObjectName extends Context.Service<ObjectName, { readonly name: string }>()("open-ship/ObjectName") {}

const RivetObjectState = Context.Service<{ readonly id: { readonly name: string } }>("Rivet.DurableObjectState");

/** The key of the session whose object builds this Layer, or `undefined` outside a session object. */
const sessionKey = Effect.gen(function* () {
	const own = yield* Effect.serviceOption(ObjectName);
	if (Option.isSome(own)) return own.value.name;
	const rivet = yield* Effect.serviceOption(RivetObjectState);
	return Option.isSome(rivet) ? rivet.value.id.name.slice(rivet.value.id.name.indexOf("/") + 1) : undefined;
});

/** The usage of one conversation on one model, summed over its calls. */
export interface ConversationUsage {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
	readonly cost: number;
}

/**
 * What the model calls of one session use. The Run of the session decided its Payer when it started: each call picks
 * the Credential from it, so a Run that a Member's Personal sign-in pays for calls on that sign-in.
 */
export interface SessionModels {
	/** The model of a Model role for this Run, as `InstanceModels.role` gives it for the Run's Payer. Throws as it does. */
	model(role: ModelRoleName): { readonly provider: string; readonly modelId: string };
	/** Call the model with a pi-ai context. */
	complete(model: { readonly provider: string; readonly modelId: string }, context: unknown): Promise<AssistantMessage>;
	/** The usage that the conversation recorded before, by `provider/model`: a session that resumes adds to it. */
	recorded(): Promise<ReadonlyMap<string, ConversationUsage>>;
	/** Record the Spend of the conversation on one model of the role: its whole usage so far. */
	record(role: ModelRoleName, provider: string, modelId: string, usage: ConversationUsage): Promise<void>;
	/** The Spend limit that the Run reached, when its calls can go to the Instance Credential; `undefined` otherwise. */
	reached(): Promise<SpendStop | undefined>;
	/**
	 * What the Run asked of this agent when it gave its own Model role or instructions (a Steward round does): the role
	 * replaces the role of the process, and the instructions follow the prose of the process in the system text.
	 */
	readonly agent?: { readonly role?: ModelRoleName; readonly instructions?: string };
}

/** The models of the session `<Instance id>/<Run name>/<agent key>`, for its Run. */
export class RunModels extends Context.Service<
	RunModels,
	{ readonly of: (sessionKey: string) => Effect.Effect<SessionModels, unknown> }
>()("open-ship/RunModels") {}

/** The output tools: a session that calls one has done its work. */
const OUTPUT_TOOLS = new Set(["submit_findings", "submit_verdict", "submit_follow_up", "finish_steward"]);

/**
 * The start of the answer that a session gets in place of a model answer when the model call fails. The Run reads the
 * error from it, as the old runtime read the failure of a subagent. Pi does not try the call again.
 */
export const MODEL_ERROR = "Open Ship model error: ";

/**
 * The start of the answer that a session gets in place of its next model call when a response before reached a Spend
 * limit of its Run. The Spend stop follows as JSON. The session ends there, and the Run stops.
 */
export const SPEND_STOP = "Open Ship Spend limit reached: ";

/** How many times a model call with a passing error (a 5xx, a rate limit) is made in all, and the waits between. */
const MODEL_ATTEMPTS = 4;
const MODEL_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

/** A finished answer with only `text`, as Effect stream parts. */
function textParts(text: string): Record<string, unknown>[] {
	return [
		{ type: "text-start", id: "0" },
		{ type: "text-delta", id: "0", delta: text },
		{ type: "text-end", id: "0" },
		{ type: "finish", reason: "stop", usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } } },
	];
}

/** Effect stream parts from one answer of pi-ai. */
function answerParts(answer: AssistantMessage): Record<string, unknown>[] {
	const parts: Record<string, unknown>[] = [];
	answer.content.forEach((content, index) => {
		const id = String(index);
		if (content.type === "text") {
			parts.push({ type: "text-start", id }, { type: "text-delta", id, delta: content.text }, { type: "text-end", id });
		} else if (content.type === "toolCall") {
			parts.push({ type: "tool-call", id: content.id, name: content.name, params: content.arguments, providerExecuted: false });
		}
	});
	parts.push({
		type: "finish",
		reason: answer.stopReason === "toolUse" ? "tool-calls" : answer.stopReason === "length" ? "length" : "stop",
		usage: {
			inputTokens: { total: answer.usage.input, uncached: undefined, cacheRead: answer.usage.cacheRead, cacheWrite: answer.usage.cacheWrite },
			outputTokens: { total: answer.usage.output, text: undefined, reasoning: undefined },
		},
	});
	return parts;
}

const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** The pi-ai context of an Effect prompt: the system text, the messages and the tools. */
function piContext(prompt: Prompt.Prompt, tools: ReadonlyArray<AiTool.Any>) {
	const messages: Message[] = [];
	let systemPrompt = "";
	for (const message of prompt.content) {
		if (message.role === "system") {
			systemPrompt += (systemPrompt ? "\n\n" : "") + message.content;
		} else if (message.role === "user") {
			const content = message.content.flatMap((part) => (part.type === "text" ? [{ type: "text" as const, text: part.text }] : []));
			messages.push({ role: "user", content, timestamp: 0 });
		} else if (message.role === "assistant") {
			const content = message.content.flatMap((part): Array<Record<string, unknown>> =>
				part.type === "text"
					? [{ type: "text" as const, text: part.text }]
					: part.type === "tool-call"
						? [{ type: "toolCall" as const, id: part.id, name: part.name, arguments: part.params as Record<string, unknown> }]
						: [],
			);
			messages.push({ role: "assistant", content, api: "replay", provider: "replay", model: "replay", usage: NO_USAGE, stopReason: "stop", timestamp: 0 } as unknown as AssistantMessage);
		} else if (message.role === "tool") {
			for (const part of message.content) {
				if (part.type !== "tool-result") continue;
				const text = typeof part.result === "string" ? part.result : JSON.stringify(part.result);
				messages.push({ role: "toolResult", toolCallId: part.id, toolName: part.name, content: [{ type: "text", text }], isError: part.isFailure, timestamp: 0 } as Message);
			}
		}
	}
	const piTools = tools.map((tool) => ({ name: tool.name, description: tool.description ?? "", parameters: AiTool.getJsonSchema(tool) as object }));
	return { systemPrompt, messages, tools: piTools };
}

/** Whether the last message of a prompt is the result of an output tool: the session has done its work. */
function endsWithOutput(prompt: Prompt.Prompt): boolean {
	const last = prompt.content.at(-1);
	return last?.role === "tool" && last.content.some((part) => part.type === "tool-result" && OUTPUT_TOOLS.has(part.name));
}

/** The usage of one pi-ai answer. */
function usageOf(answer: AssistantMessage): ConversationUsage {
	const { input, output, cacheRead, cacheWrite, totalTokens, cost } = answer.usage;
	return { input, output, cacheRead, cacheWrite, totalTokens, cost: cost.total };
}

function addUsage(a: ConversationUsage | undefined, b: ConversationUsage): ConversationUsage {
	if (!a) return b;
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		cost: a.cost + b.cost,
	};
}

/**
 * The LanguageModel of a Model role: each call goes through the pi-ai model collection of the session's Instance, to the
 * model that the Instance config maps to the role for the Payer of the session's Run. A call after the output tool
 * answers without a model call, so a session ends where a subagent of the old runtime ended.
 *
 * After each response, it records the Spend of the conversation and asks whether the Run reached a Spend limit. When it
 * did, the next call answers `SPEND_STOP` without a model call, so the session ends before its next model call, as a
 * subagent of the old runtime did. A call that fails with a passing error is made again, and a 402 is never made again.
 */
export const roleLanguageModel = (role: ModelRoleName): Layer.Layer<LanguageModel.LanguageModel, never, RunModels> =>
	Layer.effect(
		LanguageModel.LanguageModel,
		Effect.gen(function* () {
			const runModels = yield* RunModels;
			const key = yield* sessionKey;
			// One Layer for each session object: what it knows of its session stays here between calls.
			let session: SessionModels | undefined;
			let usage: Map<string, ConversationUsage> | undefined;
			let reached: SpendStop | undefined;
			const call = (options: LanguageModel.ProviderOptions) =>
				Effect.gen(function* () {
					if (endsWithOutput(options.prompt)) return textParts("Done.");
					if (key === undefined || instanceOfKey(key) === undefined) return textParts(`${MODEL_ERROR}No model: the session belongs to no Instance`);
					session ??= yield* runModels.of(key).pipe(Effect.orDie);
					const models = session;
					if (reached !== undefined) return textParts(`${SPEND_STOP}${JSON.stringify(reached)}`);
					const answer = yield* Effect.promise(async () => {
						let mapped: { readonly provider: string; readonly modelId: string };
						const ownRole = models.agent?.role ?? role;
						try {
							mapped = models.model(ownRole);
						} catch (error) {
							return { error: `No model: ${error instanceof Error ? error.message : String(error)}` };
						}
						usage ??= new Map(await models.recorded());
						const name = `${mapped.provider}/${mapped.modelId}`;
						for (let attempt = 1; ; attempt++) {
							let answer: AssistantMessage;
							try {
								const context = piContext(options.prompt, options.tools);
								if (models.agent?.instructions) context.systemPrompt += `\n\n${models.agent.instructions}`;
								answer = await models.complete(mapped, context);
							} catch (error) {
								return { error: `No model: ${error instanceof Error ? error.message : String(error)}` };
							}
							const sum = addUsage(usage.get(name), usageOf(answer));
							usage.set(name, sum);
							await models.record(ownRole, mapped.provider, mapped.modelId, sum);
							if (answer.stopReason !== "error" && answer.stopReason !== "aborted") {
								reached = await models.reached();
								return { answer };
							}
							const errorMessage = answer.errorMessage ?? "no message";
							// The account that pays has reached its payment limit: another call would be refused too.
							if (isPaymentRefusal(answer)) return { error: modelErrorText(paymentRefusalText(answer.errorMessage)) };
							if (attempt >= MODEL_ATTEMPTS || answer.stopReason === "aborted" || !isRetryableAssistantError(answer)) {
								return { error: modelErrorText(errorMessage) };
							}
							await new Promise((resolve) => setTimeout(resolve, MODEL_RETRY_DELAYS_MS[attempt - 1]));
						}
					});
					if (answer.error !== undefined) return textParts(`${MODEL_ERROR}${answer.error}`);
					return answerParts(answer.answer!);
				});
			return yield* LanguageModel.make({
				generateText: (options) => call(options) as never,
				streamText: (options) => Stream.unwrap(Effect.map(call(options), (parts) => Stream.fromIterable(parts))) as never,
			});
		}),
	);

export class LensModel extends AI.Model<LensModel>()("lens") {}
export class VerifierModel extends AI.Model<VerifierModel>()("verifier") {}
export class DeepVerifierModel extends AI.Model<DeepVerifierModel>()("deep_verifier") {}

const Severity = Schema.Literals(SEVERITIES).annotate({ description: "important, nit or pre_existing" });

export const SubmitFindings = AI.Tool(
	"submit_findings",
	{
		description: "Submit every Candidate finding of this Lens, then stop. Call it exactly once, at the end. Submit an empty list when you find nothing.",
		parameters: Schema.Struct({
			findings: Schema.Array(
				Schema.Struct({
					path: Schema.String.annotate({ description: "File path relative to the repository root" }),
					line: Schema.Int.annotate({ description: "Line number in the new version of the file" }),
					severity: Severity,
					body: Schema.String.annotate({ description: "What the problem is, what triggers it, and how to fix it, in a few sentences" }),
				}),
			),
		}),
		success: Schema.String,
	},
	() => Effect.succeed("Recorded."),
);

export const SubmitVerdict = AI.Tool(
	"submit_verdict",
	{
		description: "Submit your verdict on the Candidate finding, then stop. Call it exactly once.",
		parameters: Schema.Struct({
			verdict: Schema.Literals(["confirmed", "disproved"]).annotate({ description: "disproved when the code shows the finding is wrong; otherwise confirmed" }),
			severity: Severity,
			reason: Schema.String.annotate({ description: "One sentence that says why" }),
			same_as: Schema.optionalKey(
				Schema.Int.annotate({ description: "The number of a nearby Candidate finding that describes the same problem. Leave it out when none does" }),
			),
		}),
		success: Schema.String,
	},
	() => Effect.succeed("Recorded."),
);

export const SubmitFollowUp = AI.Tool(
	"submit_follow_up",
	{
		description: "Submit what happened to the earlier Finding, then stop. Call it exactly once.",
		parameters: Schema.Struct({
			status: Schema.Literals(["fixed", "disproved", "open"]).annotate({ description: "fixed, disproved (by a reply or the code) or open" }),
			reason: Schema.String.annotate({ description: "One sentence that says why" }),
		}),
		success: Schema.String,
	},
	() => Effect.succeed("Recorded."),
);

/** The folder of the read-only checkout that a session reads, kept with the session. `null`: it has none. */
export class CheckoutFolder extends Context.Service<CheckoutFolder, { readonly folder: string | null }>()("open-ship/CheckoutFolder") {}

const CHECKOUT_PARAMETERS: Readonly<Record<string, Schema.Top>> = {
	read: Schema.Struct({
		path: Schema.String.annotate({ description: "Path to the file to read (relative or absolute)" }),
		offset: Schema.optionalKey(Schema.Number.annotate({ description: "Line number to start reading from (1-indexed)" })),
		limit: Schema.optionalKey(Schema.Number.annotate({ description: "Maximum number of lines to read" })),
	}),
	grep: Schema.Struct({
		pattern: Schema.String.annotate({ description: "Regular expression to search for" }),
		path: Schema.optionalKey(Schema.String.annotate({ description: "File or folder to search, relative to the repository root. Default: the whole checkout" })),
		glob: Schema.optionalKey(Schema.String.annotate({ description: "Only search files that match this glob, for example *.ts" })),
		ignore_case: Schema.optionalKey(Schema.Boolean.annotate({ description: "Match without regard to case" })),
	}),
	find: Schema.Struct({
		pattern: Schema.String.annotate({ description: "Glob pattern to match file paths against" }),
		path: Schema.optionalKey(Schema.String.annotate({ description: "Folder to search, relative to the repository root. Default: the whole checkout" })),
	}),
	ls: Schema.Struct({
		path: Schema.optionalKey(Schema.String.annotate({ description: "Folder to list, relative to the repository root. Default: the root" })),
	}),
};

/** One checkout tool of the old runtime, run in the checkout that the session keeps. A refused path is an error result. */
function checkoutTool(registration: ToolRegistration) {
	return AI.Tool(
		registration.name,
		{ description: registration.description, parameters: CHECKOUT_PARAMETERS[registration.name]!, success: Schema.String },
		((args: unknown) =>
			Effect.gen(function* () {
				const { as } = yield* AI.Acting;
				const folder = typeof as.checkout === "string" ? as.checkout : undefined;
				if (folder === undefined) return yield* Effect.die(new Error("This session has no checkout"));
				const result = yield* Effect.tryPromise({
					try: async () => registration.execute(args as never, { env: await checkoutEnv(folder) } as never, BACKGROUND_CONTEXT),
					catch: (error) => (error instanceof Error ? error : new Error(String(error))),
				}).pipe(Effect.orDie);
				const text = (result.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
				if (result.isError) return yield* Effect.die(new Error(text));
				return text;
			})) as never,
	);
}

/**
 * The read-only checkout of the head commit: read, grep, find and ls, confined to the folder that the session was
 * started with. A session of a process that mentions it must be started with a `CheckoutFolder`.
 */
export const Checkout: AI.Mentionable<never, CheckoutFolder> = {
	[MentionTypeId]: {
		name: "the read-only checkout",
		tools: Effect.succeed(CHECKOUT_TOOLS.map(checkoutTool)),
		as: (context) => Effect.succeed({ checkout: Context.getOrElse(context as Context.Context<CheckoutFolder>, CheckoutFolder, () => ({ folder: null })).folder }),
	},
};

/** The prose of a process: its instructions, then the tools it may call. */
function prose(instructions: string, output: unknown): [TemplateStringsArray, unknown, unknown] {
	const strings = [`${instructions}\n\nTools: `, " and ", "."];
	return [Object.assign([...strings], { raw: [...strings] }) as unknown as TemplateStringsArray, Checkout, output];
}

export class LensGeneral extends AI.Process<LensGeneral>()("LensGeneral", {}) {}
export class LensCorrectness extends AI.Process<LensCorrectness>()("LensCorrectness", {}) {}
export class LensSecurity extends AI.Process<LensSecurity>()("LensSecurity", {}) {}
export class LensPerformance extends AI.Process<LensPerformance>()("LensPerformance", {}) {}
export class LensConcurrency extends AI.Process<LensConcurrency>()("LensConcurrency", {}) {}
export class LensTests extends AI.Process<LensTests>()("LensTests", {}) {}
export class Verifier extends AI.Process<Verifier>()("Verifier", {}) {}
export class DeepVerifier extends AI.Process<DeepVerifier>()("DeepVerifier", {}) {}
export class FollowUp extends AI.Process<FollowUp>()("FollowUp", {}) {}
export class DeepFollowUp extends AI.Process<DeepFollowUp>()("DeepFollowUp", {}) {}

const LENSES = {
	general: LensGeneral,
	correctness: LensCorrectness,
	security: LensSecurity,
	performance: LensPerformance,
	concurrency: LensConcurrency,
	tests: LensTests,
} as const satisfies Record<LensName, unknown>;

// A Layer of one agent process, of any of them. `reviewProcesses` names what they provide together.
type ProcessLayer = Layer.Layer<never, never, AI.DefaultModel | AI.Harness>;
const lensLayer = (lens: LensName): ProcessLayer =>
	LENSES[lens].toLayer({ description: `Review one pull request with the ${lens} Lens.` })(...prose(lensInstructions(lens), SubmitFindings));
const verifierLayer = (tag: typeof Verifier | typeof DeepVerifier): ProcessLayer =>
	tag.toLayer({ description: "Try to disprove one Candidate finding of a Lens." })(...prose(VERIFIER_INSTRUCTIONS, SubmitVerdict));
const followUpLayer = (tag: typeof FollowUp | typeof DeepFollowUp): ProcessLayer =>
	tag.toLayer({ description: "Decide what happened to one Finding of an earlier Review." })(...prose(FOLLOW_UP_INSTRUCTIONS, SubmitFollowUp));

/** The Pi harness of one Model role: its sessions run on the model of the role, and keep their state in `storage`. */
export function harness<Self>(model: AI.ModelClass<Self, string>, role: ModelRoleName, storage: Layer.Layer<Pi.Storage>) {
	return Layer.mergeAll(Pi.HarnessLive, AI.DefaultModel(model)).pipe(
		Layer.provideMerge(Layer.mergeAll(storage, model.layer(roleLanguageModel(role)))),
	);
}

/**
 * Every agent process of a Review, with Pi storage from `storage`: memory in tests, the actor's SQLite on Rivet. Each
 * process gets a harness of its own: a harness that two processes share runs the sessions of both with the prose of one.
 */
export function reviewProcesses(storage: Layer.Layer<Pi.Storage>) {
	const on =
		<Self>(model: AI.ModelClass<Self, string>, role: ModelRoleName) =>
				(process: ProcessLayer) =>
			Layer.provide(process, harness(model, role, storage));
	const lens = on(LensModel, "lens");
	const verifier = on(VerifierModel, "verifier");
	const deep = on(DeepVerifierModel, "deep_verifier");
	const processes = Layer.mergeAll(
		lens(lensLayer("general")),
		lens(lensLayer("correctness")),
		lens(lensLayer("security")),
		lens(lensLayer("performance")),
		lens(lensLayer("concurrency")),
		lens(lensLayer("tests")),
		verifier(verifierLayer(Verifier)),
		verifier(followUpLayer(FollowUp)),
		deep(verifierLayer(DeepVerifier)),
		deep(followUpLayer(DeepFollowUp)),
	);
	return processes as unknown as Layer.Layer<ReviewProcess, never, RunModels>;
}

/** The agent processes of a Review. */
export type ReviewProcess =
	| LensGeneral
	| LensCorrectness
	| LensSecurity
	| LensPerformance
	| LensConcurrency
	| LensTests
	| Verifier
	| DeepVerifier
	| FollowUp
	| DeepFollowUp;

/** What one agent of a Run is asked: as `AgentRequest` of the Durable runtime gives it. */
export interface AgentAsk {
	readonly role: ModelRoleName;
	readonly prompt: string;
	readonly output: { readonly name: string };
	readonly checkout?: string;
}

/** The output of an agent, or why it has none. */
export interface AgentAnswer {
	readonly value: unknown;
	/** The model error, when the agent ended with no output because a model call failed. */
	readonly error: string | undefined;
	/** The Spend limit that ended the agent before its next model call, when it ended with no output. */
	readonly stopped?: SpendStop;
}

/** Runs the agents of Review Runs: one session for each agent key of a Run. */
export class ReviewAgents extends Context.Service<
	ReviewAgents,
	{
		readonly run: (instance: InstanceId, runName: string, key: string, ask: AgentAsk) => Effect.Effect<AgentAnswer, unknown, RuntimeContext>;
	}
>()("open-ship/ReviewAgents") {}

type AnyClient = AI.ProcessClient<CheckoutFolder>;

export const ReviewAgentsLive = Layer.effect(
	ReviewAgents,
	Effect.gen(function* () {
		const lenses: Record<string, AnyClient> = {};
		for (const [name, tag] of Object.entries(LENSES)) lenses[name] = (yield* tag) as unknown as AnyClient;
		const verifier = (yield* Verifier) as unknown as AnyClient;
		const deepVerifier = (yield* DeepVerifier) as unknown as AnyClient;
		const followUp = (yield* FollowUp) as unknown as AnyClient;
		const deepFollowUp = (yield* DeepFollowUp) as unknown as AnyClient;
		const clientOf = (key: string, ask: AgentAsk): AnyClient | undefined => {
			const deep = ask.role === "deep_verifier";
			if (ask.output.name === "submit_findings") return lenses[key.slice(key.indexOf("/") + 1)];
			if (ask.output.name === "submit_verdict") return deep ? deepVerifier : verifier;
			if (ask.output.name === "submit_follow_up") return deep ? deepFollowUp : followUp;
			return undefined;
		};
		return {
			run: (instance, runName, key, ask) =>
				Effect.gen(function* () {
					const client = clientOf(key, ask);
					if (client === undefined) return yield* Effect.die(new Error(`No Review agent for ${key} with ${ask.output.name}`));
					const name = objectKey(instance, `${runName}/${key}`);
					yield* client.start(name, { as: Context.make(CheckoutFolder, { folder: ask.checkout ?? null }) });
					const session = client.get(name);
					// The same request ID after a restart: a session that answered gives the answer it stored.
					yield* session.prompt(ask.prompt, { requestId: "start" });
					let value: unknown;
					let error: string | undefined;
					let stopped: SpendStop | undefined;
					let after: number | undefined;
					do {
						const page = yield* session.history({ take: 100, ...(after !== undefined && { after }) });
						for (const { item } of page.items) {
							if (item.type !== "assistant") continue;
							const output = item.toolCalls.find((call) => call.name === ask.output.name);
							if (output) value = output.input;
							if (item.text.startsWith(MODEL_ERROR)) error = item.text.slice(MODEL_ERROR.length);
							if (item.text.startsWith(SPEND_STOP)) stopped = JSON.parse(item.text.slice(SPEND_STOP.length)) as SpendStop;
						}
						after = page.next;
					} while (after !== undefined);
					if (value !== undefined) return { value, error: undefined };
					return { value, error, ...(stopped !== undefined && { stopped }) };
				}),
		};
	}),
);

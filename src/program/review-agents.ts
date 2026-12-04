// The agents of a Review on the Pi harness. Each Lens, the verifier and the follow-up of an earlier Finding is an
// AI.Process, and the verifier and the follow-up each have a Deep form that runs on the deep_verifier role. A session
// reads the read-only checkout of the head commit with read, grep, find and ls, and ends by calling its output tool,
// and the session ends there.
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
import { CHECKOUT_TOOLS, checkoutEnv } from "./checkout-tools.ts";
import type { ModelRoleName } from "../instance-config/instance-config.ts";
import { isPaymentRefusal, modelErrorText, paymentRefusalText } from "../models/models.ts";
import { ForgeAccessError } from "../shared/errors.ts";
import type { SpendStop } from "../spend/spend.ts";
import { SEVERITIES } from "../review/findings.ts";
import { CLASSIFICATION_DESCRIPTION, POSTING_TOOL_DESCRIPTIONS } from "../approvals/classifiers.ts";
import { FOLLOW_UP_INSTRUCTIONS, type LensName, lensInstructions, VERIFIER_INSTRUCTIONS } from "../review/lenses.ts";
import { type InstanceId, instanceOfKey, objectKey } from "./instance-id.ts";

/**
 * The name of the object that hosts a session: the session key, `<Instance id>/...`. The in-memory object host gives
 * it. On Rivet, the Durable Object state names the object `<binding>/<session key>`.
 */
export class ObjectName extends Context.Service<ObjectName, { readonly name: string }>()("open-ship/ObjectName") {}

const RivetObjectState = Context.Service<{ readonly id: { readonly name: string } }>("Rivet.DurableObjectState");

/** The key of the session whose object builds this Layer, or `undefined` outside a session object. */
export const sessionKey = Effect.gen(function* () {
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
	 * Tell the Run that the model provider refused a call of this session with HTTP 402: send `RefusePayment` with the
	 * session key to the aggregate of the Run.
	 */
	refusePayment(): Promise<void>;
	/**
	 * What the Run asked of this agent, for a process that runs on the Model role that the Run names (a Classifier): the
	 * Model role, and the cost budget of the conversation in US dollars.
	 */
	readonly asked: AgentAsked;
}

/** What a Run asks of an agent whose process does not fix it: the Model role, and the cost budget. */
export interface AgentAsked {
	readonly role?: ModelRoleName;
	readonly costUsd?: number;
	/** The instructions of the Run for this agent: they come first in the system prompt. */
	readonly instructions?: string;
	/** How many model calls one answer of the agent may take; the Pi harness allows 100 when the Run names none. */
	readonly maxTurns?: number;
}

/** The record in which a Run keeps what it asked of the agent `<Run name>/<agent key>`. */
export function agentAskedKey(agent: string): string {
	return `${agent}/agent`;
}

/** The models of the session `<Instance id>/<Run name>/<agent key>`, for its Run. */
export class RunModels extends Context.Service<
	RunModels,
	{ readonly of: (sessionKey: string) => Effect.Effect<SessionModels, unknown> }
>()("open-ship/RunModels") {}

/** The output tools: a session that calls one has done its work. */
const OUTPUT_TOOLS = new Set(["submit_findings", "submit_verdict", "submit_follow_up", "submit_classification", "finish_steward"]);

/**
 * The start of the answer that a session gets in place of a model answer when the conversation passed the cost budget
 * of its agent. The cost of the conversation follows as JSON. The session ends there.
 */
export const BUDGET_STOP = "Open Ship agent budget reached: ";

/**
 * The start of the answer that a session gets in place of a model answer when the model call fails. The Run reads the
 * error from it. Pi does not try the call again.
 */
export const MODEL_ERROR = "Open Ship model error: ";

/**
 * The start of the answer that a session gets in place of its next model call when a response before reached a Spend
 * limit of its Run. The Spend stop follows as JSON. The session ends there, and the Run stops.
 */
export const SPEND_STOP = "Open Ship Spend limit reached: ";

/**
 * The answer of a session whose Spend check could not read the Forge, such as a Repo config through a token broker
 * that fails: the Run stops at a `ForgeAccessError`, and the next event starts it
 * again. JSON of `ForgeFailure` follows it.
 */
export const FORGE_ERROR = "Open Ship Forge error: ";

/** A `ForgeAccessError` as it crosses from a session to its Run. */
export interface ForgeFailure {
	readonly message: string;
	readonly detail: string;
}

/** The `ForgeAccessError` of a failure that a session reported. */
export function forgeErrorOf(failure: ForgeFailure): ForgeAccessError {
	const head = failure.message.endsWith(`: ${failure.detail}`) ? failure.message.slice(0, -(failure.detail.length + 2)) : failure.message;
	return new ForgeAccessError(head, failure.detail);
}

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

/** How many model calls the agent made since the last input: the assistant messages after the last user message. */
function turnsSinceInput(prompt: Prompt.Prompt): number {
	let turns = 0;
	for (const message of prompt.content) {
		if (message.role === "user") turns = 0;
		else if (message.role === "assistant") turns++;
	}
	return turns;
}

/** The pi-ai context of an Effect prompt: the system text, the messages and the tools. */
function piContext(prompt: Prompt.Prompt, tools: ReadonlyArray<AiTool.Any>, instructions?: string) {
	const messages: Message[] = [];
	let systemPrompt = instructions ?? "";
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
 * answers without a model call, so the session ends after its output tool.
 *
 * After each response, it records the Spend of the conversation and asks whether the Run reached a Spend limit. When it
 * did, the next call answers `SPEND_STOP` without a model call, so the session ends before its next model call. A call that fails with a passing error is made again, and a 402 is never made again.
 */
export const roleLanguageModel = (fixed: ModelRoleName | "asked"): Layer.Layer<LanguageModel.LanguageModel, never, RunModels> =>
	Layer.effect(
		LanguageModel.LanguageModel,
		Effect.gen(function* () {
			const runModels = yield* RunModels;
			const key = yield* sessionKey;
			// One Layer for each session object: what it knows of its session stays here between calls.
			let session: SessionModels | undefined;
			let usage: Map<string, ConversationUsage> | undefined;
			let reached: SpendStop | undefined;
			let spent: number | undefined;
			const call = (options: LanguageModel.ProviderOptions) =>
				Effect.gen(function* () {
					if (endsWithOutput(options.prompt)) return textParts("Done.");
					if (key === undefined || instanceOfKey(key) === undefined) return textParts(`${MODEL_ERROR}No model: the session belongs to no Instance`);
					session ??= yield* runModels.of(key).pipe(Effect.orDie);
					const models = session;
					if (reached !== undefined) return textParts(`${SPEND_STOP}${JSON.stringify(reached)}`);
					if (spent !== undefined) return textParts(`${BUDGET_STOP}${JSON.stringify({ cost: spent })}`);
					// At its turn limit, the agent ends with no output, as the Pi harness ends a run at its `maxTurns`.
					const maxTurns = models.asked.maxTurns;
					if (maxTurns !== undefined && turnsSinceInput(options.prompt) >= maxTurns) return textParts(`The agent took its limit of ${maxTurns} turns.`);
					const role = fixed === "asked" ? models.asked.role : fixed;
					// One model call: its answer, or `retry` for an error that passes, such as a 5xx or a rate limit.
					type Attempt =
						| { readonly answer: AssistantMessage }
						| { readonly error: string }
						| { readonly spent: number }
						| { readonly forge: ForgeFailure }
						| { readonly retry: true };
					const answer = yield* Effect.gen(function* () {
						let mapped: { readonly provider: string; readonly modelId: string };
						let named: ModelRoleName;
						try {
							if (role === undefined) throw new Error("the Run named no Model role for this agent");
							named = role;
							mapped = models.model(named);
						} catch (error) {
							return { error: `No model: ${error instanceof Error ? error.message : String(error)}` };
						}
						const known = usage ?? (usage = new Map(yield* Effect.promise(() => models.recorded())));
						const name = `${mapped.provider}/${mapped.modelId}`;
						const attempt = (count: number): Promise<Attempt> =>
							(async () => {
								let answer: AssistantMessage;
								try {
									answer = await models.complete(mapped, piContext(options.prompt, options.tools, models.asked.instructions));
								} catch (error) {
									return { error: `No model: ${error instanceof Error ? error.message : String(error)}` };
								}
								const sum = addUsage(known.get(name), usageOf(answer));
								known.set(name, sum);
								await models.record(named, mapped.provider, mapped.modelId, sum);
								if (answer.stopReason !== "error" && answer.stopReason !== "aborted") {
									// An answer past the cost budget is dropped: the agent stops at its budget.
									const budget = models.asked.costUsd;
									const cost = [...known.values()].reduce((total, used) => total + used.cost, 0);
									if (budget !== undefined && cost >= budget) return { spent: cost };
									try {
										reached = await models.reached();
									} catch (error) {
										if (error instanceof ForgeAccessError) return { forge: { message: error.message, detail: error.detail } satisfies ForgeFailure };
										throw error;
									}
									return { answer };
								}
								// The account that pays has reached its payment limit: another call would be refused too. The Run learns it
								// from the command, and the error text only says why the session ended.
								if (isPaymentRefusal(answer)) {
									await models.refusePayment();
									return { error: modelErrorText(paymentRefusalText(answer.errorMessage)) };
								}
								if (count >= MODEL_ATTEMPTS || answer.stopReason === "aborted" || !isRetryableAssistantError(answer)) {
									return { error: modelErrorText(answer.errorMessage ?? "no message") };
								}
								return { retry: true };
							})();
						for (let count = 1; ; count++) {
							const result = yield* Effect.promise(() => attempt(count));
							if (!("retry" in result)) return result;
							// The wait runs on the Effect clock (the test clock in tests). A stop of the host during the wait interrupts it,
							// and the session makes the call again when it resumes.
							yield* Effect.sleep(MODEL_RETRY_DELAYS_MS[count - 1]!);
						}
					});
					if ("spent" in answer) {
						spent = answer.spent;
						return textParts(`${BUDGET_STOP}${JSON.stringify({ cost: spent })}`);
					}
					if ("forge" in answer) return textParts(`${FORGE_ERROR}${JSON.stringify(answer.forge)}`);
					if ("error" in answer) return textParts(`${MODEL_ERROR}${answer.error}`);
					return answerParts(answer.answer);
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

/** One checkout tool (see `CHECKOUT_TOOLS`), run in the checkout that the session keeps. A refused path is an error result. */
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

/** What a session that calls host tools acts for: its Instance, and the scope that its Run gave it. */
export class AgentScope extends Context.Service<AgentScope, { readonly instance: string; readonly scope: unknown }>()("open-ship/AgentScope") {}

/**
 * Runs a host tool of an Instance (see `defineHostTool`) for a session: the Instance program gives it. A refusal of the
 * tool fails with its message, which the model reads as an error result.
 */
export class HostToolRunner extends Context.Service<
	HostToolRunner,
	{ readonly run: (instance: string, name: string, args: unknown, scope: unknown) => Effect.Effect<string, Error> }
>()("open-ship/HostToolRunner") {}

/** The parameters of the host tools with which a Classifier run posts on the pull request, by tool name. */
const POSTING_TOOL_PARAMETERS: Readonly<Record<keyof typeof POSTING_TOOL_DESCRIPTIONS, Schema.Top>> = {
	post_finding: Schema.Struct({
		path: Schema.String.annotate({ description: "File path relative to the repository root" }),
		line: Schema.Int.annotate({ description: "A line of the new version of the file that the diff adds or shows" }),
		severity: Severity,
		body: Schema.String.annotate({ description: "What the problem is and why it matters, in a few sentences" }),
	}),
	resolve_finding: Schema.Struct({ id: Schema.String.annotate({ description: "The Finding ID, such as f-1a2b3c4d" }) }),
	reopen_finding: Schema.Struct({ id: Schema.String.annotate({ description: "The Finding ID, such as f-1a2b3c4d" }) }),
	post_comment: Schema.Struct({ text: Schema.String.annotate({ description: "The comment, in Markdown" }) }),
};

/** One host tool, run on the Instance of the session with the scope that its Run gave it. */
function hostTool(name: keyof typeof POSTING_TOOL_DESCRIPTIONS) {
	return AI.Tool(
		name,
		{ description: POSTING_TOOL_DESCRIPTIONS[name], parameters: POSTING_TOOL_PARAMETERS[name], success: Schema.String },
		((args: unknown) =>
			Effect.gen(function* () {
				const { as } = yield* AI.Acting;
				const runner = yield* HostToolRunner;
				if (typeof as.instance !== "string") return yield* Effect.die(new Error("This session acts for no Instance"));
				return yield* runner.run(as.instance, name, args, as.scope).pipe(Effect.orDie);
			})) as never,
	);
}

/** Host tools that a session may call, which act with the scope that the session was started with (`AgentScope`). */
function hostTools(names: readonly (keyof typeof POSTING_TOOL_DESCRIPTIONS)[], label: string): AI.Mentionable<HostToolRunner, AgentScope> {
	return {
		[MentionTypeId]: {
			name: label,
			tools: Effect.succeed(names.map(hostTool)),
			as: (context: Context.Context<never>) => {
				const found = Context.getOrElse(context as Context.Context<AgentScope>, AgentScope, () => ({ instance: "", scope: null }));
				return Effect.succeed({ instance: found.instance, scope: found.scope });
			},
		},
	} as never;
}

const FindingTools = hostTools(["post_finding", "resolve_finding", "reopen_finding"], "the Finding tools");
const CommentTool = hostTools(["post_comment"], "the comment tool");

export const SubmitClassification = AI.Tool(
	"submit_classification",
	{
		description: CLASSIFICATION_DESCRIPTION,
		parameters: Schema.Struct({
			answers: Schema.Array(
				Schema.Struct({
					output: Schema.String.annotate({ description: "The output name" }),
					value: Schema.String.annotate({ description: "One of the output's words, or a whole number for a numeric output" }),
				}),
			),
		}),
		success: Schema.String,
	},
	() => Effect.succeed("Recorded."),
);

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
export function harness<Self>(model: AI.ModelClass<Self, string>, role: ModelRoleName | "asked", storage: Layer.Layer<Pi.Storage>) {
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
		<Self>(model: AI.ModelClass<Self, string>, role: ModelRoleName | "asked") =>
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
		...[...CLASSIFIERS.values()].map(({ tag, form }) => on(AskedModel, "asked")(classifierLayer(tag, form))),
	);
	return processes as unknown as Layer.Layer<ReviewProcess, never, RunModels | HostToolRunner>;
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
	| DeepFollowUp
	| ClassifierProcess;

/** A Classifier process: the model of the Model role that the Run names (see `AgentAsked`). */
export class AskedModel extends AI.Model<AskedModel>()("asked") {}

/** The tools of a Classifier run besides its output: the checkout (`code`), the Finding tools and the comment tool. */
interface ClassifierForm {
	readonly code: boolean;
	readonly findings: boolean;
	readonly comment: boolean;
}

/** The process of a Classifier run, one for each set of tools, so that the model gets only the tools of its definition. */
type ClassifierProcess = { readonly "~open-ship/ClassifierProcess": true };

function classifierName(form: ClassifierForm): string {
	return `Classifier${form.code ? "Code" : ""}${form.findings ? "Findings" : ""}${form.comment ? "Comment" : ""}`;
}

const CLASSIFIERS = new Map(
	[false, true].flatMap((code) =>
		[false, true].flatMap((findings) =>
			[false, true].map((comment) => {
				const form = { code, findings, comment };
				// biome-ignore lint: the class of each set of tools is made here, by name.
				const tag: any = class extends AI.Process<any>()(classifierName(form), {}) {};
				return [classifierName(form), { tag, form }] as const;
			}),
		),
	),
);

/**
 * The prose of a Classifier process. The instructions of a Classifier depend on its definition: the model of the
 * session puts the instructions that the Run gave (`AgentAsked`) before this prose in the system prompt.
 */
function classifierLayer(tag: any, form: ClassifierForm): ProcessLayer {
	const mentions: unknown[] = [...(form.code ? [Checkout] : []), ...(form.findings ? [FindingTools] : []), ...(form.comment ? [CommentTool] : []), SubmitClassification];
	const head = "Answer the question of the Classifier that the instructions above name.\n\nTools: ";
	const strings = [head, ...mentions.slice(1).map((_, i) => (i === mentions.length - 2 ? " and " : ", ")), "."];
	const template = Object.assign([...strings], { raw: [...strings] }) as unknown as TemplateStringsArray;
	return tag.toLayer({ description: "Answer the question of one custom Classifier about one pull request." })(template, ...mentions);
}

/** What one agent of a Run is asked: as `AgentRequest` of the Durable runtime gives it. */
export interface AgentAsk {
	readonly role: ModelRoleName;
	readonly prompt: string;
	readonly output: { readonly name: string };
	readonly checkout?: string;
	/** The names of the host tools that the agent may call, and the scope that they act with. */
	readonly tools?: readonly string[];
	readonly scope?: unknown;
	/** The time budget: the agent stops at `at` on the Instance clock, which `now` reads. */
	readonly deadline?: { readonly at: number; readonly now: () => number };
}

/** The output of an agent, or why it has none. */
export interface AgentAnswer {
	readonly value: unknown;
	/** The model error, when the agent ended with no output because a model call failed. */
	readonly error: string | undefined;
	/** The Spend limit that ended the agent before its next model call, when it ended with no output. */
	readonly stopped?: SpendStop;
	/** The budget of the agent that stopped it: its time or its cost. */
	readonly over?: "time" | "cost";
	/** The cost of the conversation when its cost budget stopped it, in US dollars. */
	readonly costUsd?: number;
	/** The Forge failure that ended the agent with no output. */
	readonly forge?: ForgeFailure;
}

/** What the live view of a Run shows of one agent session: whether it works now, and its transcript items after a point. */
export interface AgentTranscript {
	readonly working: boolean;
	readonly items: readonly AI.SessionEntry[];
}

/**
 * The record that names one agent of a Run for the live view: the Run, the agent key, and how to find its session (the
 * Steward, or a Review agent by what the Run asked of it). The value names the Run, because the record key of an agent
 * of Run `a` can start like the key of Run `a/2`.
 */
export interface LiveAgent {
	readonly run: string;
	readonly key: string;
	readonly role: ModelRoleName;
	/** Set for a Review agent or a Classifier: what the Run asked of it. */
	readonly ask?: Pick<AgentAsk, "role" | "output" | "checkout" | "tools">;
}

/** The record key of the `LiveAgent` record of the agent `<run>/<key>`. */
export function liveAgentKey(agent: string): string {
	return `${agent}/live`;
}

/**
 * The transcript of a session after `after` (all of it when `undefined`), and whether it works now. A session that never
 * started has no items and does not work.
 */
export const readTranscript = (
	session: { readonly status: AI.Session["status"]; readonly history: AI.Session["history"] },
	after: number | undefined,
): Effect.Effect<AgentTranscript, unknown, RuntimeContext> =>
	Effect.gen(function* () {
		const state = yield* session.status;
		const items: AI.SessionEntry[] = [];
		let cursor = after;
		for (;;) {
			const page = yield* session.history({ take: 100, ...(cursor !== undefined && { after: cursor }) });
			items.push(...page.items);
			if (page.next === undefined) break;
			cursor = page.next;
		}
		return { working: state.status === "working", items };
	});

/** Runs the agents of Review Runs: one session for each agent key of a Run. */
export class ReviewAgents extends Context.Service<
	ReviewAgents,
	{
		readonly run: (instance: InstanceId, runName: string, key: string, ask: AgentAsk) => Effect.Effect<AgentAnswer, unknown, RuntimeContext>;
		/** The transcript of the session of an agent of a Run after `after`, for the live view. */
		readonly transcript: (
			instance: InstanceId,
			runName: string,
			key: string,
			ask: Pick<AgentAsk, "role" | "output" | "checkout" | "tools">,
			after: number | undefined,
		) => Effect.Effect<AgentTranscript, unknown, RuntimeContext>;
	}
>()("open-ship/ReviewAgents") {}

type AnyClient = AI.ProcessClient<CheckoutFolder>;

/** Waits until the Instance clock reaches the deadline. It looks every 100 ms of real time, so a test clock moves it. */
const passed = (deadline: { readonly at: number; readonly now: () => number }) =>
	Effect.gen(function* () {
		while (deadline.now() < deadline.at) yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 100)));
	});

export const ReviewAgentsLive = Layer.effect(
	ReviewAgents,
	Effect.gen(function* () {
		const lenses: Record<string, AnyClient> = {};
		for (const [name, tag] of Object.entries(LENSES)) lenses[name] = (yield* tag) as unknown as AnyClient;
		const verifier = (yield* Verifier) as unknown as AnyClient;
		const deepVerifier = (yield* DeepVerifier) as unknown as AnyClient;
		const followUp = (yield* FollowUp) as unknown as AnyClient;
		const deepFollowUp = (yield* DeepFollowUp) as unknown as AnyClient;
		const classifiers = new Map<string, AnyClient>();
		for (const [name, { tag }] of CLASSIFIERS) classifiers.set(name, (yield* (tag as typeof Verifier)) as unknown as AnyClient);
		const clientOf = (key: string, ask: Pick<AgentAsk, "role" | "output" | "checkout" | "tools">): AnyClient | undefined => {
			const deep = ask.role === "deep_verifier";
			if (ask.output.name === "submit_findings") return lenses[key.slice(key.indexOf("/") + 1)];
			if (ask.output.name === "submit_verdict") return deep ? deepVerifier : verifier;
			if (ask.output.name === "submit_follow_up") return deep ? deepFollowUp : followUp;
			if (ask.output.name === "submit_classification") {
				const tools = new Set(ask.tools ?? []);
				return classifiers.get(classifierName({ code: ask.checkout !== undefined, findings: tools.has("post_finding"), comment: tools.has("post_comment") }));
			}
			return undefined;
		};
		return {
			transcript: (instance, runName, key, ask, after) =>
				Effect.gen(function* () {
					const client = clientOf(key, ask);
					if (client === undefined) return { working: false, items: [] };
					return yield* readTranscript(client.get(objectKey(instance, `${runName}/${key}`)), after);
				}),
			run: (instance, runName, key, ask) =>
				Effect.gen(function* () {
					const client = clientOf(key, ask);
					if (client === undefined) return yield* Effect.die(new Error(`No Review agent for ${key} with ${ask.output.name}`));
					const name = objectKey(instance, `${runName}/${key}`);
					const as = Context.add(Context.make(CheckoutFolder, { folder: ask.checkout ?? null }), AgentScope, { instance, scope: ask.scope ?? null });
					yield* client.start(name, { as: as as never });
					const session = client.get(name);
					// The same request ID after a restart: a session that answered gives the answer it stored.
					const answered = session.prompt(ask.prompt, { requestId: "start" });
					if (ask.deadline === undefined) yield* answered;
					else {
						const late = yield* Effect.raceFirst(Effect.as(answered, false), Effect.as(passed(ask.deadline), true));
						if (late) {
							// The model may never answer: the interrupt does not wait for it.
							yield* Effect.forkDetach(Effect.ignore(session.interrupt));
							return { value: undefined, error: undefined, over: "time" as const };
						}
					}
					let value: unknown;
					let error: string | undefined;
					let stopped: SpendStop | undefined;
					let spent: number | undefined;
					let forge: ForgeFailure | undefined;
					let after: number | undefined;
					do {
						const page = yield* session.history({ take: 100, ...(after !== undefined && { after }) });
						for (const { item } of page.items) {
							if (item.type !== "assistant") continue;
							const output = item.toolCalls.find((call) => call.name === ask.output.name);
							if (output) value = output.input;
							if (item.text.startsWith(MODEL_ERROR)) error = item.text.slice(MODEL_ERROR.length);
							if (item.text.startsWith(SPEND_STOP)) stopped = JSON.parse(item.text.slice(SPEND_STOP.length)) as SpendStop;
							if (item.text.startsWith(BUDGET_STOP)) spent = (JSON.parse(item.text.slice(BUDGET_STOP.length)) as { cost: number }).cost;
							if (item.text.startsWith(FORGE_ERROR)) forge = JSON.parse(item.text.slice(FORGE_ERROR.length)) as ForgeFailure;
						}
						after = page.next;
					} while (after !== undefined);
					if (spent !== undefined) return { value: undefined, error: undefined, over: "cost" as const, costUsd: spent };
					if (value !== undefined) return { value, error: undefined };
					return { value, error, ...(stopped !== undefined && { stopped }), ...(forge !== undefined && { forge }) };
				}),
		};
	}),
);

// The Steward agent on the Pi harness. A Steward round is one session of the Steward process. Its tools act in the
// round's Sandbox (read, write, edit and bash) and on the Instance (push, reply_to_review_comment and
// rerun_failed_job). The harness and its model Credential stay on the Instance: the Sandbox only gets the commands and
// the files (ADR 0003). The session knows its round by what it was started as: the Instance, the Sandbox id, the
// descriptor of the Sandbox environment, and the record that holds the scope of its host tools.
import * as AI from "@alchemy.run/ai";
import { MentionTypeId } from "@alchemy.run/ai/Process";
import type * as Pi from "@alchemy.run/pi";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { Json } from "../durable/durable.ts";
import { CODING_TOOLS } from "../durable/workspace.ts";
import { errorText } from "../shared/errors.ts";
import type { SpendStop } from "../spend/spend.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";
import {
	type AgentAnswer,
	type AgentTranscript,
	FORGE_ERROR,
	type ForgeFailure,
	harness,
	MODEL_ERROR,
	RunModels,
	readTranscript,
	SPEND_STOP,
	sessionKey,
} from "./review-agents.ts";

/** What a Steward session acts as: its round. Stored with the session, so a session that resumes finds its Sandbox. */
export interface RoundAs {
	readonly instance: InstanceId;
	/** The Sandbox id, also the key that the `AI.Sandboxes` Layer opens it by. */
	readonly sandboxId: string;
	/** The descriptor of the Sandbox environment of the round. */
	readonly environment: Json;
	/** The record that holds the scope of the host tools; it starts as `scope`. */
	readonly scopeKey: string;
	readonly scope: Json;
}

export class Round extends Context.Service<Round, RoundAs>()("open-ship/StewardRound") {}

/** The record in which a Run keeps the round of its Steward agent `<Run name>/<agent key>`. */
export function roundKey(agent: string): string {
	return `${agent}/round`;
}

/** What the Steward tools need from the Instance program. */
export interface StewardToolsShape {
	/** The round of the session with this key, from the record of its Run; `undefined` when the Run kept none. */
	readonly round: (sessionKey: string) => Effect.Effect<RoundAs | undefined, unknown, RuntimeContext>;
	/** The ExecutionEnv of the coding tools in the round's Sandbox. */
	readonly env: (round: RoundAs) => Effect.Effect<ExecutionEnv, unknown, RuntimeContext>;
	/** Call a host tool of the Steward of the round's Instance. A refusal fails with the text that the model reads. */
	readonly host: (round: RoundAs, name: string, args: unknown) => Effect.Effect<string, Error, RuntimeContext>;
	/** Close the connection of the coding tools to a Sandbox that the round is about to remove. */
	readonly release: (sandboxId: string) => void;
}

export class StewardTools extends Context.Service<StewardTools, StewardToolsShape>()("open-ship/StewardTools") {}

const PATH = Schema.String.annotate({ description: "Path to the file (relative or absolute)" });

/** The parameters of the coding tools, as pi's tools take them. */
const CODING_PARAMETERS: Readonly<Record<string, Schema.Top>> = {
	read: Schema.Struct({
		path: PATH,
		offset: Schema.optionalKey(Schema.Number.annotate({ description: "Line number to start reading from (1-indexed)" })),
		limit: Schema.optionalKey(Schema.Number.annotate({ description: "Maximum number of lines to read" })),
	}),
	write: Schema.Struct({ path: PATH, content: Schema.String.annotate({ description: "Content to write to the file" }) }),
	edit: Schema.Struct({
		path: PATH,
		edits: Schema.optionalKey(
			Schema.Array(
				Schema.Struct({
					oldText: Schema.String.annotate({ description: "Exact text for one targeted replacement. It must be unique in the original file." }),
					newText: Schema.String.annotate({ description: "Replacement text for this targeted edit." }),
				}),
			).annotate({ description: "One or more targeted replacements" }),
		),
		oldText: Schema.optionalKey(Schema.String),
		newText: Schema.optionalKey(Schema.String),
	}),
	bash: Schema.Struct({
		command: Schema.String.annotate({ description: "Bash command to execute" }),
		timeout: Schema.optionalKey(Schema.Number.annotate({ description: "Timeout in seconds (optional, no default timeout)" })),
	}),
};

/** The parameters and the description of each host tool, as the Steward engine defines them. */
const HOST_TOOLS: Readonly<Record<string, { readonly description: string; readonly parameters: Schema.Top }>> = {
	push: {
		description:
			"Commit every change in your working folder with `message`, then push your new commits to the pull request head branch. The Instance does the push; you have no credentials. It refuses other branches, force-pushes and tags.",
		parameters: Schema.Struct({
			message: Schema.optionalKey(Schema.String.annotate({ description: "Commit message for uncommitted changes" })),
			note: Schema.optionalKey(
				Schema.String.annotate({
					description:
						"A short note for people, shown in the push comment: for example, what you could not install or run, and what a setup script or a Sandbox secret would add",
				}),
			),
			branch: Schema.optionalKey(Schema.String.annotate({ description: "Leave it out: the only allowed branch is the pull request head branch" })),
			force: Schema.optionalKey(Schema.Boolean.annotate({ description: "Leave it out: force-pushes are refused" })),
			tag: Schema.optionalKey(Schema.String.annotate({ description: "Leave it out: tag pushes are refused" })),
		}),
	},
	reply_to_review_comment: {
		description:
			"Reply in the thread of a review comment that this round answers. Say what you changed and pushed, or, for a large or design change, why you changed nothing and what the author could decide.",
		parameters: Schema.Struct({
			comment_id: Schema.Int.annotate({ description: "The ID of the review comment, as the prompt gives it" }),
			body: Schema.String.annotate({ description: "Your reply, in Markdown" }),
		}),
	},
	rerun_failed_job: {
		description:
			"Run the failed GitHub Actions job of a failing check on the head commit again, when its log shows a flaky failure (a timeout, a network error, a lost runner) and not a fault in the code. The Instance runs it again; you have no credentials. Each job runs again at most once for each head commit, and only GitHub Actions jobs can run again.",
		parameters: Schema.Struct({ check_name: Schema.String.annotate({ description: "The name of the failing check, as the prompt gives it" }) }),
	},
};

/**
 * The round that a tool call belongs to: from the record of the Run of its session, or else as its session was started.
 * The record also holds after a restart of the Instance.
 */
function roundOf(tools: StewardToolsShape, key: string | undefined) {
	return Effect.gen(function* () {
		const kept = key === undefined ? undefined : yield* tools.round(key).pipe(Effect.orElseSucceed(() => undefined));
		if (kept !== undefined) return kept;
		const { as } = yield* AI.Acting;
		return as as unknown as RoundAs;
	});
}

/**
 * The part of pi's tool API that the coding tools use: the environment, and the output and remarks of one call. The
 * text for the model is the output that the tool gave or streamed, then its remarks, such as an exit code.
 */
function toolCall(env: ExecutionEnv) {
	let streamed = "";
	const remarks: string[] = [];
	const decoder = new TextDecoder();
	return {
		api: {
			env,
			outputWindow: undefined,
			output: (chunk: string | Uint8Array) => {
				streamed += typeof chunk === "string" ? chunk : decoder.decode(chunk);
			},
			retainedOutput: () => ({ text: streamed, truncated: false }),
			diagnostic: (diagnostic: { readonly message: string }) => {
				remarks.push(diagnostic.message);
			},
		},
		text(result: { readonly output?: readonly { readonly type: string; readonly text?: string }[]; readonly diagnostics?: readonly { readonly message: string }[] }): string {
			const output = result.output ? result.output.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("") : streamed;
			const all = [...remarks, ...(result.diagnostics ?? []).map((d) => d.message)];
			return all.length === 0 ? output : `${output}${output.endsWith("\n") || output === "" ? "" : "\n"}${all.join("\n")}`;
		},
	};
}

/** A pi coding tool, run in the round's Sandbox. An error result of the tool is an error for the model. */
function codingTool(registration: ToolRegistration, tools: StewardToolsShape, key: string | undefined) {
	return AI.Tool(
		registration.name,
		{ description: registration.description, parameters: CODING_PARAMETERS[registration.name]!, success: Schema.String },
		((args: unknown) =>
			Effect.gen(function* () {
				// The model reads why the Sandbox did not open, as it did on the old runtime.
				const env = yield* tools.env(yield* roundOf(tools, key)).pipe(
					Effect.mapError((error) => new Error(errorText(error))),
					Effect.orDie,
				);
				const prepared = registration.prepareArguments ? registration.prepareArguments(args) : args;
				const call = toolCall(env);
				const result = yield* Effect.tryPromise({
					try: () => registration.execute(prepared as never, call.api as never, BACKGROUND_CONTEXT),
					catch: (error) => (error instanceof Error ? error : new Error(String(error))),
				}).pipe(Effect.orDie);
				const text = call.text(result);
				if (result.isError) return yield* Effect.die(new Error(text));
				return text;
			})) as never,
	);
}

/** A host tool of the Steward engine, run on the Instance. A thrown error is an error for the model. */
function hostTool(name: string, tools: StewardToolsShape, key: string | undefined) {
	const { description, parameters } = HOST_TOOLS[name]!;
	return AI.Tool(
		name,
		{ description, parameters, success: Schema.String },
		((args: unknown) => Effect.flatMap(roundOf(tools, key), (round) => tools.host(round, name, args).pipe(Effect.orDie))) as never,
	);
}

/** The working folder of a round: the coding tools in its Sandbox and the host tools of the Steward. */
export const Workspace: AI.Mentionable<StewardTools, Round> = {
	[MentionTypeId]: {
		name: "the working folder",
		tools: Effect.gen(function* () {
			const tools = yield* StewardTools;
			// The tools are built in the object of their session, so they know its key.
			const key = yield* sessionKey;
			return [
				...CODING_TOOLS.map((registration) => codingTool(registration, tools, key)),
				...Object.keys(HOST_TOOLS).map((name) => hostTool(name, tools, key)),
			];
		}),
		as: (context) => Effect.succeed({ ...Context.get(context as Context.Context<Round>, Round) } as unknown as AI.Stored),
	},
};

export const FinishSteward = AI.Tool(
	"finish_steward",
	{
		description: "End the Steward work. Call it once, after you pushed your change or decided that you cannot make it.",
		parameters: Schema.Struct({
			summary: Schema.String.annotate({ description: "What you found and what you changed, or why you changed nothing, in a few sentences" }),
		}),
		success: Schema.String,
	},
	() => Effect.succeed("Recorded."),
);

export class StewardModel extends AI.Model<StewardModel>()("steward") {}

export class Steward extends AI.Process<Steward>()("Steward", {}) {}

/**
 * The Steward process with Pi storage from `storage`. The Model role and the instructions of a round come with the
 * round (the Steward instructions and the project instructions of the base branch), so the prose only names the tools.
 */
export function stewardProcess(storage: Layer.Layer<Pi.Storage>) {
	const strings = ["Keep one pull request green.\n\nTools: ", " and ", "."];
	const prose = Object.assign([...strings], { raw: [...strings] }) as unknown as TemplateStringsArray;
	const process = Steward.toLayer({ description: "Fix one pull request in one Steward round." })(prose, Workspace, FinishSteward);
	// A harness of its own: the Review processes build the same Pi harness Layer, and a shared one would give the Lens
	// sessions the coding tools of the Steward in place of the tools of their read-only checkout.
	return Layer.provide(process as unknown as Layer.Layer<Steward, never, AI.DefaultModel | AI.Harness>, Layer.fresh(harness(StewardModel, "asked", storage))) as unknown as Layer.Layer<
		Steward,
		never,
		RunModels | StewardTools
	>;
}

/** What a Run asks of a Steward round. */
export interface RoundAsk {
	readonly prompt: string;
	readonly round: RoundAs;
}

/** Runs the Steward rounds of Runs: one session for each agent key of a Run. */
export class StewardAgents extends Context.Service<
	StewardAgents,
	{
		readonly run: (instance: InstanceId, runName: string, key: string, ask: RoundAsk) => Effect.Effect<AgentAnswer, unknown, RuntimeContext>;
		/** The transcript of the session of a round after `after`, for the live view. */
		readonly transcript: (instance: InstanceId, runName: string, key: string, after: number | undefined) => Effect.Effect<AgentTranscript, unknown, RuntimeContext>;
		readonly release: (sandboxId: string) => void;
	}
>()("open-ship/StewardAgents") {}

type RoundClient = AI.ProcessClient<Round>;

export const StewardAgentsLive = Layer.effect(
	StewardAgents,
	Effect.gen(function* () {
		const client = (yield* Steward) as unknown as RoundClient;
		const tools = yield* StewardTools;
		return {
			release: tools.release,
			transcript: (instance, runName, key, after) => readTranscript(client.get(objectKey(instance, `${runName}/${key}`)), after),
			run: (instance, runName, key, ask) =>
				Effect.gen(function* () {
					const name = objectKey(instance, `${runName}/${key}`);
					yield* client.start(name, { as: Context.make(Round, ask.round) });
					const session = client.get(name);
					// The same request ID after a restart: a session that answered gives the answer it stored.
					yield* session.prompt(ask.prompt, { requestId: "start" });
					let value: unknown;
					let error: string | undefined;
					let stopped: SpendStop | undefined;
					let forge: ForgeFailure | undefined;
					let after: number | undefined;
					do {
						const page = yield* session.history({ take: 100, ...(after !== undefined && { after }) });
						for (const { item } of page.items) {
							if (item.type !== "assistant") continue;
							const output = item.toolCalls.find((call) => call.name === "finish_steward");
							if (output) value = output.input;
							if (item.text.startsWith(MODEL_ERROR)) error = item.text.slice(MODEL_ERROR.length);
							if (item.text.startsWith(SPEND_STOP)) stopped = JSON.parse(item.text.slice(SPEND_STOP.length)) as SpendStop;
							if (item.text.startsWith(FORGE_ERROR)) forge = JSON.parse(item.text.slice(FORGE_ERROR.length)) as ForgeFailure;
						}
						after = page.next;
					} while (after !== undefined);
					if (value !== undefined) return { value, error: undefined };
					return { value, error, ...(stopped !== undefined && { stopped }), ...(forge !== undefined && { forge }) };
				}),
		};
	}),
);

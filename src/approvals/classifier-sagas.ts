// The Classifier runs as Domain sagas. A start records the run on its `ClassifierRun` aggregate (`classifier-run.ts`).
// The `ClassifierRuns` policy starts the `RunClassifier` saga of each run that starts. The saga carries out the steps
// of the Classifier engine through the `ClassifierWork` port: `prepare` (the Model role and the checkout), `classify`
// (the agent session, inside the time and cost budget of the Classifier), `post` (what the posting tools staged), then
// `stop` or `clean`. Its last step records the result with `RecordClassifierResult`, and the policy then requests an
// Approvals evaluation of the head commit.
//
// A Spend limit, a 402 of the model provider, a rejected Personal sign-in and a run that nothing pays for stop the run:
// its result is an `error` that says why. A step that still fails after its retries gives `error` too. Without access
// to the Forge, the run ends with no result, and the next event evaluates again.
//
// This module also gives the engine its `ClassifierRunStore`, gives the session model what the run asked of it, and
// answers the old record keys of the Classifier runs (`recordOf`).
import * as Domain from "@alchemy.run/domain";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Activity } from "effect/workflow";
import type { ModelRoleName } from "../instance-config/instance-config.ts";
import type { InstanceModels, PaidBy } from "../models/models.ts";
import type { AgentStop } from "../program/agent-stop.ts";
import { type InstanceId, instanceOfKey, objectKey } from "../program/instance-id.ts";
import { legacyReader } from "../program/legacy-records.ts";
import type { AgentAsked, ReviewAgents } from "../program/review-agents.ts";
import { stopOnAnswer } from "../program/runs.ts";
import { untilStopped } from "../program/saga-runs.ts";
import { notPaidStop, type RunStop, RunStopError, SpendLimitReached } from "../runs/stops.ts";
import type { Json, StartRunResult } from "../runs/workflow.ts";
import { errorText, ForgeAccessError, isTransientError } from "../shared/errors.ts";
import type { SpendAccount, SpendGuard } from "../spend/spend.ts";
import { ApprovalsQueue, RequestApprovals } from "./approvals-state.ts";
import {
	AskClassifierAgent,
	ClassifierFindings,
	ClassifierResultRecorded,
	ClassifierResultSchema,
	ClassifierRun,
	ClassifierRunStarted,
	type ClassifierRunState,
	RecordClassifierFindings,
	RecordClassifierResult,
	RefuseClassifierPayment,
	StageClassifierPosts,
	StartClassifierRun,
	StopClassifierAgent,
} from "./classifier-run.ts";
import {
	type ClassifierDefinition,
	type ClassifierEngine,
	type ClassifierFindingState,
	type ClassifierInput,
	type ClassifierResult,
	type ClassifierRunContext,
	type ClassifierRunStore,
	type Staged,
	stoppedResult,
	unfinishedResult,
} from "./classifiers.ts";
import { pullRequestKey } from "./records.ts";

/** How many times a step runs before its transient error ends the run, and the wait before each retry. */
const STEP_ATTEMPTS = 3;
const STEP_RETRY_DELAYS_MS = [1_000, 5_000];

/** Why a run stops before it answers (`RunStop` of `src/runs/stops.ts`). */
const RunStopSchema = Schema.Struct({
	reason: Schema.Literals(["spend", "not-paid", "sign-in-rejected", "payment"]),
	title: Schema.String,
	message: Schema.String,
	pausable: Schema.optional(Schema.Boolean),
});

/**
 * How a step of a run ended. `ok`: the step gave its result (`null`: no result yet). `stop`: a stop ends the run.
 * `failed`: the step still failed after its retries. `forge`: Open Ship has no access to the Forge.
 */
export const ClassifierStepOutcome = Schema.Union([
	Schema.Struct({ type: Schema.Literal("ok"), result: Schema.NullOr(ClassifierResultSchema) }),
	Schema.Struct({ type: Schema.Literal("stop"), stop: RunStopSchema }),
	Schema.Struct({ type: Schema.Literal("failed"), error: Schema.String }),
	Schema.Struct({ type: Schema.Literal("forge"), message: Schema.String }),
]);
export type ClassifierStepOutcome = typeof ClassifierStepOutcome.Type;

const RunArgs = { instance: Schema.String, run: Schema.String };

/**
 * The Classifier engine of each Instance, as the saga calls it. Each step takes the Run name, and never fails: an
 * error comes back as its outcome. `stop` cleans up a run that a stop ended and says why on the pull request; `clean`
 * removes the checkout of a run.
 */
export class ClassifierWork extends Domain.ExternalSystem("ClassifierWork", {
	prepare: { args: RunArgs, success: ClassifierStepOutcome },
	classify: { args: RunArgs, success: ClassifierStepOutcome },
	post: { args: RunArgs, success: ClassifierStepOutcome },
	stop: { args: { ...RunArgs, stop: RunStopSchema } },
	clean: { args: RunArgs },
}) {}

/** One Classifier run. Its key is the id of its `ClassifierRun` aggregate: the Instance id and the Run name. */
export class RunClassifier extends Domain.Saga("RunClassifier", { key: Schema.String, input: { run: Schema.String } }) {}

/** How a run ends after a step that did not give its result. */
function endOf(outcome: Exclude<ClassifierStepOutcome, { type: "ok" }>): { outcome: "failed" | "stopped"; result: ClassifierResult | null } {
	switch (outcome.type) {
		case "stop":
			return { outcome: "stopped", result: stoppedResult(outcome.stop) };
		case "failed":
			return { outcome: "failed", result: unfinishedResult(outcome.error) };
		case "forge":
			return { outcome: "failed", result: null };
	}
}

export const RunClassifierLive = RunClassifier.toLayer(
	Effect.gen(function* () {
		const work = yield* ClassifierWork;
		const runs = yield* ClassifierRun;
		return Effect.fn(function* ({ key, run }) {
			const args = { instance: instanceOfKey(key) ?? "", run };
			// A stop of the host suspends each step, and a boot runs it again: each step is safe to run again.
			const step = (name: string, op: Effect.Effect<ClassifierStepOutcome, never, RuntimeContext>) =>
				Activity.make({ name, success: ClassifierStepOutcome, execute: untilStopped(op) });
			let outcome = yield* step("prepare", work.prepare(args));
			if (outcome.type === "ok" && outcome.result === null) outcome = yield* step("classify", work.classify(args));
			let end: { outcome: "done" | "failed" | "stopped"; result: ClassifierResult | null };
			if (outcome.type === "ok") {
				const result = outcome.result ?? { status: "error" as const, reason: "no result" };
				const posted = yield* step("post", work.post(args));
				end = posted.type === "ok" ? { outcome: "done", result } : endOf(posted);
			} else end = endOf(outcome);
			if (outcome.type === "stop") {
				const { stop } = outcome;
				yield* Activity.make({ name: "stop", execute: untilStopped(work.stop({ ...args, stop })) });
			} else yield* Activity.make({ name: "clean", execute: untilStopped(work.clean(args)) });
			yield* Activity.make({
				name: "result",
				execute: untilStopped(runs.send(new RecordClassifierResult({ run: key, ...end }), { commandId: `${key}/result` }).pipe(Effect.asVoid, Effect.orDie)),
			});
		});
	}),
);

/** Starts the saga of each run that starts, and requests an Approvals evaluation when a run records its result. */
export class ClassifierRuns extends Domain.Policy("ClassifierRuns", { from: ClassifierRun, on: [ClassifierRunStarted, ClassifierResultRecorded] }) {}

export const ClassifierRunsLive = ClassifierRuns.toLayer(
	Effect.gen(function* () {
		const sagas = yield* RunClassifier;
		const runs = yield* ClassifierRun;
		const queues = yield* ApprovalsQueue;
		return ({ source, event }) =>
			Effect.gen(function* () {
				if (event._tag === "ClassifierRunStarted") {
					yield* sagas.start(source.id, { run: event.run });
					return;
				}
				// A stored result can change the Approvals Check, so the Policy is evaluated again. The command ID names the
				// run, so a result that comes again requests nothing new.
				if (event.result === null) return;
				const instance = (instanceOfKey(source.id) ?? "") as InstanceId;
				const { run, pullRequest, headSha } = yield* runs.get(source.id);
				const requestId = `${run}/done`;
				const request = { requestId, run: `${pullRequest}/approvals/${headSha}/${requestId}`, headSha, cause: { type: "event" as const } };
				yield* queues.send(new RequestApprovals({ pullRequest: objectKey(instance, pullRequest), request }), { commandId: `request/${pullRequest}/${requestId}` });
			}).pipe(Effect.orDie);
	}),
);

/** The policy and the saga of the Classifier runs, for `OpenShip.layer`. They need `ClassifierWork` and `HostStops`. */
export const classifierHandlers = Layer.mergeAll(ClassifierRunsLive, RunClassifierLive);

type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;
type Runs = Context.Service.Shape<typeof ClassifierRun>;
type Findings = Context.Service.Shape<typeof ClassifierFindings>;

/** What the `ClassifierWork` port needs of one Instance. */
export interface ClassifierHost {
	readonly engine: ClassifierEngine;
	readonly models: InstanceModels;
	readonly spend: SpendGuard;
	/** The "My AI subscription" page of the dashboard, which the comment of a run that nothing pays for links to. */
	readonly mySignInUrl: string;
	readonly log: (message: string, error?: unknown) => void;
	/** The run `runName` as its steps see it; `undefined` when no run of that name started. */
	context(runName: string, run: RunPromise): Promise<ClassifierRunContext | undefined>;
}

/** The Classifier engine of each Instance. The Instance program gives it from its Instance runtimes. */
export class ClassifierHosts extends Context.Service<ClassifierHosts, { readonly of: (instance: InstanceId) => Effect.Effect<ClassifierHost, unknown> }>()(
	"open-ship/ClassifierHosts",
) {}

/** The Spend account of a run: the Approvals Agent of its pull request. */
function accountOf(input: ClassifierInput): SpendAccount {
	return { agent: "approvals", repo: `${input.owner}/${input.repo}`, pullRequest: input.number, baseRef: input.baseRef };
}

/**
 * Run one step: a transient error runs it again, up to `STEP_ATTEMPTS` times in all. A stop, no access to the Forge
 * and an error that does not pass come back as the outcome.
 */
async function attempt(host: ClassifierHost, runName: string, phase: string, body: () => Promise<ClassifierResult | null>): Promise<ClassifierStepOutcome> {
	for (let attempt = 1; ; attempt++) {
		try {
			return { type: "ok", result: await body() };
		} catch (error) {
			if (error instanceof RunStopError) return { type: "stop", stop: { ...error.runStop(host.mySignInUrl) } };
			if (error instanceof ForgeAccessError) {
				host.log(`${error.message}. The Run stopped; the next event starts it again.`);
				return { type: "forge", message: error.message };
			}
			if (attempt < STEP_ATTEMPTS && isTransientError(error)) {
				host.log(`Run ${runName}: the step ${phase} failed, and runs again`, error);
				await new Promise((resolve) => setTimeout(resolve, STEP_RETRY_DELAYS_MS[attempt - 1]));
				continue;
			}
			host.log(`Run ${runName}: the step ${phase} failed`, error);
			return { type: "failed", error: errorText(error) };
		}
	}
}

export const ClassifierWorkLive = ClassifierWork.toLayer(
	Effect.gen(function* () {
		const hosts = yield* ClassifierHosts;
		/** Run `body` with the host and the run; a run that cannot be read fails the step. */
		const withRun = <A>(instance: string, runName: string, body: (host: ClassifierHost, run: ClassifierRunContext) => Promise<A>, none: A) =>
			Effect.gen(function* () {
				const host = yield* hosts.of(instance as InstanceId);
				const context = yield* Effect.context<RuntimeContext>();
				const promise: RunPromise = (effect) => Effect.runPromiseWith(context)(effect);
				const run = yield* Effect.tryPromise(() => host.context(runName, promise));
				if (run === undefined) return none;
				return yield* Effect.promise(() => body(host, run));
			});
		const failed = (error: unknown): ClassifierStepOutcome => ({ type: "failed", error: errorText(error) });
		const step = (instance: string, runName: string, body: (host: ClassifierHost, run: ClassifierRunContext) => Promise<ClassifierStepOutcome>) =>
			withRun(instance, runName, body, failed(new Error(`no Classifier run ${runName}`))).pipe(Effect.catch((error) => Effect.succeed(failed(error))));
		return {
			prepare: ({ instance, run: runName }) =>
				step(instance, runName, async (host, run) => {
					const outcome = await attempt(host, runName, "prepare", () => host.engine.prepare(run));
					// A run that nothing pays for does only its first step, then ends.
					if (outcome.type === "ok" && run.paidBy.type === "none") return { type: "stop", stop: { ...notPaidStop(run.paidBy, host.mySignInUrl) } };
					return outcome;
				}),
			classify: ({ instance, run: runName }) =>
				step(instance, runName, (host, run) =>
					attempt(host, runName, "classify", async () => {
						// The Spend limits count only what the Instance pays: they apply when a model call can go to the Instance Credential.
						const definition = run.input.definition as ClassifierDefinition;
						if (host.models.instanceMayPay(run.paidBy, [definition.model])) {
							const limit = await host.spend.check(accountOf(run.input));
							if (limit) throw new SpendLimitReached(limit);
						}
						return host.engine.classify(run);
					}),
				),
			post: ({ instance, run: runName }) =>
				step(instance, runName, (host, run) => attempt(host, runName, "post", async () => (await host.engine.post(run), null))),
			stop: ({ instance, run: runName, stop }) =>
				withRun(
					instance,
					runName,
					(host, run) => host.engine.stopped(run, stop as RunStop).catch((error: unknown) => host.log(`Run ${runName}: the stop failed`, error)),
					undefined,
				).pipe(Effect.catch(() => Effect.void)),
			clean: ({ instance, run: runName }) =>
				Effect.gen(function* () {
					const host = yield* hosts.of(instance as InstanceId);
					yield* Effect.promise(() => host.engine.clean(runName));
				}).pipe(Effect.catch(() => Effect.void)),
		};
	}),
);

/** A JSON copy of `value`: a command field of `Schema.Unknown` takes no `undefined`. */
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

/** The `ClassifierRunStore` of an Instance, on its `ClassifierRun` and `ClassifierFindings` aggregates. */
export function classifierRunStore(options: {
	readonly instance: InstanceId;
	readonly models: InstanceModels;
	readonly runs: Runs;
	readonly findings: Findings;
	readonly run: RunPromise;
}): ClassifierRunStore {
	const { instance, models, runs, findings, run } = options;
	const idOf = (runName: string) => objectKey(instance, runName);
	return {
		async start({ name, pr, headSha, input, roles, payer, spendStopped }) {
			const id = idOf(name);
			if ((await run(runs.get(id))).status !== "None") return "run-exists";
			// The Payer is decided before the start and kept in the run, so a replay does not change it.
			const paidBy = await models.paidBy(payer, roles);
			if (spendStopped && models.instanceMayPay(paidBy, roles) && (await spendStopped())) return "spend-stopped";
			const start = new StartClassifierRun({ run: id, name, pullRequest: pullRequestKey(pr), headSha, input: json(input), paidBy: json(paidBy) });
			return run(
				runs.send(start).pipe(
					Effect.as<StartRunResult>("started"),
					Effect.catchTag("ClassifierRunExists", () => Effect.succeed<StartRunResult>("run-exists")),
				),
			);
		},
		staged: async (runName) => ((await run(runs.get(idOf(runName)))).staged as Staged | null) ?? null,
		async stage(runName, staged) {
			await run(runs.send(new StageClassifierPosts({ run: idOf(runName), staged: json(staged) as Staged })));
		},
		findings: async (key) => ((await run(findings.get(idOf(key)))).findings as ClassifierFindingState[] | null) ?? null,
		async recordFindings(key, list) {
			await run(findings.send(new RecordClassifierFindings({ list: idOf(key), findings: json(list) as ClassifierFindingState[] })));
		},
	};
}

/**
 * The run `runName` as its steps see it, with its agent on a session of the Review agents. The first ask of the agent
 * is kept on the aggregate, so the time budget runs from the first call, also after a restart; the session reports a
 * 402 or a stop there.
 */
export async function classifierRunContext(options: {
	readonly instance: InstanceId;
	readonly runName: string;
	readonly runs: Runs;
	readonly run: RunPromise;
	readonly agents: Context.Service.Shape<typeof ReviewAgents>;
	readonly models: InstanceModels;
	readonly now: () => number;
}): Promise<ClassifierRunContext | undefined> {
	const { instance, runName, runs, run, agents, models, now } = options;
	const id = objectKey(instance, runName);
	const state = await run(runs.get(id));
	if (state.status === "None") return undefined;
	const paidBy = state.paidBy as PaidBy;
	return {
		runName,
		input: state.input as ClassifierInput,
		paidBy,
		now,
		async agentWithin(key, request, budget) {
			const tools = request.tools?.map((tool) => tool.name);
			let asked = (await run(runs.get(id))).asked;
			if (asked === null) {
				const ask = {
					role: request.role,
					costUsd: budget.costUsd,
					instructions: request.instructions,
					...(request.maxTurns !== undefined && { maxTurns: request.maxTurns }),
					startedAt: now(),
					output: request.output.name,
					...(request.checkout !== undefined && { checkout: request.checkout }),
					...(tools !== undefined && { tools }),
				};
				await run(runs.send(new AskClassifierAgent({ run: id, asked: ask })));
				asked = (await run(runs.get(id))).asked ?? ask;
			}
			const answer = await run(
				agents.run(instance, runName, key, {
					role: request.role,
					prompt: request.prompt,
					output: request.output,
					...(request.checkout !== undefined && { checkout: request.checkout }),
					...(tools !== undefined && { tools }),
					...(request.scope !== undefined && { scope: request.scope }),
					deadline: { at: asked.startedAt + budget.timeMs, now },
				}),
			);
			if (answer.over !== undefined) return { value: undefined, stopped: answer.over, costUsd: 0 };
			if (answer.value === undefined) {
				const told = await run(runs.get(id));
				if (told.stop?.reason === "budget") return { value: undefined, stopped: "cost", costUsd: told.stop.costUsd };
				await stopOnAnswer(paidBy, models, { refused: told.refused, stop: (told.stop ?? undefined) as AgentStop | undefined });
			}
			return { value: answer.value as never, costUsd: 0 };
		},
	};
}

/** The Run name of a Classifier session `<Run name>/classifier`; `undefined` for another session. */
function classifierRunOfSession(rest: string): string | undefined {
	return /#\d+\/classifier\/.+\/classifier$/.test(rest) ? rest.slice(0, -"/classifier".length) : undefined;
}

/**
 * What the model of a Classifier session reads of its run: the Payer, the Spend account, the Model roles, what the run
 * asks, and where it reports a 402 or a stop. `undefined` for a session that is not a Classifier session.
 */
export async function classifierRunModel(runs: Runs, run: RunPromise, instance: InstanceId, rest: string) {
	const runName = classifierRunOfSession(rest);
	if (runName === undefined) return undefined;
	const id = objectKey(instance, runName);
	const state: ClassifierRunState = await run(runs.get(id));
	if (state.status === "None") return undefined;
	const input = state.input as ClassifierInput;
	const asked = state.asked;
	return {
		name: runName,
		paidBy: state.paidBy as PaidBy,
		account: accountOf(input),
		roles: [(input.definition as ClassifierDefinition).model] as readonly ModelRoleName[],
		asked: (asked === null
			? {}
			: { role: asked.role, costUsd: asked.costUsd, instructions: asked.instructions, ...(asked.maxTurns !== undefined && { maxTurns: asked.maxTurns }) }) as AgentAsked,
		refusePayment: () => run(runs.send(new RefuseClassifierPayment({ run: id }))).then(() => undefined),
		stop: (stop: AgentStop) => run(runs.send(new StopClassifierAgent({ run: id, stop }))).then(() => undefined),
	};
}

/** The old record keys of the Classifier runs: the result of a run, and the Findings of a Classifier call. */
const RESULT_KEY = /^([^/#\s]+\/[^/#\s]+#\d+\/classifier\/.+)\/result$/;
const FINDINGS_KEY = /^[^/#\s]+\/[^/#\s]+#\d+\/classifier-findings\//;

/** Answers the old record keys of the Classifier runs (`recordOf`) from their aggregates. */
export const classifierLegacyReader = legacyReader(
	Effect.gen(function* () {
		const runs = yield* ClassifierRun;
		const findings = yield* ClassifierFindings;
		return {
			name: "classifier",
			answers: (key: string) => RESULT_KEY.test(key) || FINDINGS_KEY.test(key),
			read: (instance: InstanceId, key: string) => {
				const result = RESULT_KEY.exec(key);
				if (result) return Effect.map(runs.get(objectKey(instance, result[1]!)), (state) => structuredClone(state.result ?? null) as Json);
				return Effect.map(findings.get(objectKey(instance, key)), (state) => structuredClone(state.findings ?? null) as Json);
			},
		};
	}),
);


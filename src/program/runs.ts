// The Runs of the Instance program. A Run of a Durable workflow (`defineWorkflow`) starts with a command to the pull
// request aggregate, and the RunSteps policy carries out its steps: it runs the step that the aggregate names, then
// records the next step and its state there. A policy runs at least once, so a step that a restart cuts off runs again,
// with the same input and state. Each step stays idempotent, and an agent session answers a repeated request from
// what it stored.
//
// A step can sleep, as a Steward session does between its events. A signal puts an event in the inbox of the Run and
// wakes it; a WakeRun command that the policy schedules wakes it at its time.
import * as Domain from "@alchemy.run/domain";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { type DurableRuntime, type Json, type AgentRequest, type RunContext, type SignalRunResult, type StartRunResult, type StepResult, type Workflow } from "../runs/workflow.ts";
import { ModelPaymentRefused, notPaidStop, PersonalSignInRejected, RunStopError, type RunStop, SpendLimitReached, spendStop } from "../runs/stops.ts";
import { type InstanceModels, INSTANCE_PAYS, type PaidBy } from "../models/models.ts";
import type { SpendGuard } from "../spend/spend.ts";
import { ForgeAccessError, isTransientError } from "../shared/errors.ts";
import { type InstanceId, instanceOfKey } from "./instance-id.ts";
import {
	EndRun,
	latestRun,
	PullRequest,
	RecordStep,
	RunSignalled,
	RunStarted,
	RunWoke,
	runOwnerOf,
	SignalRun,
	StartRun,
	startBlocked,
	StepRecorded,
	WakeRun,
	WriteRecord,
} from "./pull-request.ts";
import { ClaimRequest, RequestClaims, requestClaimsId } from "./request-claims.ts";
import { type AgentStop, forgeErrorOfStop } from "./agent-stop.ts";
import { LegacyRecords } from "./legacy-records.ts";
import { type AgentAsk, agentAskedKey, type LiveAgent, liveAgentKey, ReviewAgents } from "./review-agents.ts";
import { roundKey, StewardAgents } from "./steward-agent.ts";

/** How many times a step runs before its transient error fails the Run, and the wait before each retry. */
const STEP_ATTEMPTS = 3;
const STEP_RETRY_DELAYS_MS = [1_000, 5_000];

/** What the Run host needs of one Instance: its workflows by name, its models, its Spend limits, its clock, and where it logs. */
export interface RunInstance {
	readonly workflows: ReadonlyMap<string, Workflow<any, any>>;
	readonly models: InstanceModels;
	readonly spend: SpendGuard;
	/** The "My AI subscription" page of the dashboard, which the comment of a Run that nothing pays for links to. */
	readonly mySignInUrl: string;
	readonly now: () => number;
	readonly log: (message: string, error?: unknown) => void;
}

export class RunInstances extends Context.Service<
	RunInstances,
	{ readonly of: (instance: InstanceId) => Effect.Effect<RunInstance, unknown> }
>()("open-ship/RunInstances") {}

type PullRequests = Context.Service.Shape<typeof PullRequest>;
type Claims = Context.Service.Shape<typeof RequestClaims>;
type Legacy = Context.Service.Shape<typeof LegacyRecords>;
type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;

/** The aggregate of a record key or a Run name: its pull request, or its Repo for a Run of a whole Repo. */
function pullRequestIdOf(instance: InstanceId, key: string): string {
	const id = runOwnerOf(instance, key);
	if (id === undefined) throw new Error(`The key ${JSON.stringify(key)} names no pull request and no Repo`);
	return id;
}

/**
 * The record of `key` (`recordOf`): the reader of a Run kind that moved to new state answers its old keys; the records
 * of the aggregate that the key belongs to answer the rest. A key with no record reads `null`.
 */
export async function readRecord(prs: PullRequests, run: RunPromise, instance: InstanceId, key: string, legacy: Legacy): Promise<Json> {
	const reader = legacy.readerOf(key);
	if (reader !== undefined) return structuredClone(await run(reader.read(instance, key)));
	const state = await run(prs.get(pullRequestIdOf(instance, key)));
	return (structuredClone(state.records[key]) as Json | undefined) ?? null;
}

async function writeRecord(prs: PullRequests, run: RunPromise, instance: InstanceId, key: string, value: Json): Promise<void> {
	await run(prs.send(new WriteRecord({ pullRequest: pullRequestIdOf(instance, key), key, value })));
}

/** The records of the Runs of an Instance, on the aggregate that each key belongs to. `read` is `recordOf`. */
export function runRecords(prs: PullRequests, run: RunPromise, instance: InstanceId, legacy: Legacy) {
	return {
		read: (key: string) => readRecord(prs, run, instance, key, legacy),
		write: (key: string, value: Json) => writeRecord(prs, run, instance, key, value),
		async update(key: string, change: (value: Json) => Json): Promise<Json> {
			const value = change(await readRecord(prs, run, instance, key, legacy));
			await writeRecord(prs, run, instance, key, value);
			return value;
		},
	};
}

/**
 * The Durable runtime of an Instance: it starts and signals Runs and reads and writes records, for the modules that start
 * a Review or a Steward session. The dashboard reads the Runs through `programRuns`.
 */
export function runHost(options: {
	readonly instance: InstanceId;
	readonly prs: PullRequests;
	readonly models: InstanceModels;
	readonly run: RunPromise;
	/** The readers of the old record keys of the Run kinds that moved to new state. */
	readonly legacy: Legacy;
	/** The request claims of the Instance. Without them, `claimRequest` throws. */
	readonly claims?: Claims;
	/** The Instance clock: the start time of each Run. */
	readonly now?: () => number;
}): DurableRuntime {
	const { instance, prs, models, run, claims, legacy } = options;
	return {
		async startRun(workflow, request) {
			const roles = workflow.spend?.roles(request.input) ?? [];
			const paidBy = await models.paidBy(request.payer, roles);
			const pullRequest = pullRequestIdOf(instance, request.name);
			const again = request.again ?? "never";
			if (request.spendStopped && models.instanceMayPay(paidBy, roles)) {
				// A request that starts nothing never checks the Spend, so it never says that a Spend limit stopped it.
				const blocked = startBlocked(await run(prs.get(pullRequest)), { ...request, again, at: options.now?.() });
				if (blocked !== undefined) return blocked;
				if (await request.spendStopped()) return "spend-stopped";
			}
const start = new StartRun({
				pullRequest,
				name: request.name,
				requestId: request.requestId,
				again,
				workflow: workflow.name,
				phase: workflow.start,
				input: request.input,
				paidBy,
				...(options.now && { at: options.now() }),
			});
			return run(
				prs.send(start).pipe(
					Effect.as<StartRunResult>("started"),
					Effect.catchTags({
						DuplicateRequest: () => Effect.succeed<StartRunResult>("duplicate-request"),
						RunExists: () => Effect.succeed<StartRunResult>("run-exists"),
						RunActive: () => Effect.succeed<StartRunResult>("run-active"),
					}),
				),
			);
		},
		readRecord: (key) => readRecord(prs, run, instance, key, legacy),
		writeRecord: (key, value) => writeRecord(prs, run, instance, key, value),
		async signalRun(name, requestId, event) {
			const pullRequest = pullRequestIdOf(instance, name);
			const state = await run(prs.get(pullRequest));
			if (state.runs[latestRun(state, name)]?.status !== "running") return "no-run";
			const receipt = await run(prs.send(new SignalRun({ pullRequest, name, requestId, event })));
			return (receipt.reply.delivered ? "delivered" : "duplicate-request") satisfies SignalRunResult;
		},
		async claimRequest(requestId) {
			if (!claims) throw new Error("claimRequest is not on the Instance program yet");
			const at = options.now?.();
			const receipt = await run(claims.send(new ClaimRequest({ claims: requestClaimsId(instance), requestId, ...(at !== undefined && { at }) })));
			return receipt.reply.claimed;
		},
		close: async () => {},
	};
}

/**
 * The Run context that a step gets: its agents run as sessions of the Review agents, or of the Steward for an agent
 * with a workspace. Its records are on the aggregate, and its events come from the inbox of the Run.
 */
function runContext(options: {
	readonly instance: InstanceId;
	readonly runName: string;
	readonly paidBy: PaidBy;
	readonly models: InstanceModels;
	readonly prs: PullRequests;
	readonly agents: Context.Service.Shape<typeof ReviewAgents>;
	readonly steward: Context.Service.Shape<typeof StewardAgents>;
	readonly run: RunPromise;
	readonly legacy: Legacy;
	readonly now: () => number;
	/** The events in the inbox of the Run when the step started. */
	readonly inbox: readonly Json[];
	/** How many events of the inbox the step took: `events()` takes all of them. */
	readonly taken: { count: number };
}): RunContext {
	const { instance, runName, prs, agents, steward, run, legacy } = options;
	const errors = new Map<string, string | undefined>();
	/** What the session of agent `key` told the Run: whether it sent `RefusePayment` during this step, and the stop it sent with `AgentStopped`. */
	const toldOf = async (key: string): Promise<AgentTold> => {
		const found = (await run(prs.get(pullRequestIdOf(instance, runName)))).runs[runName];
		return { refused: found?.refused?.includes(key) ?? false, stop: found?.stops?.[key] };
	};
	/** What the agent of `key` is asked, as `AgentRequest` gives it. */
	const ask = (request: AgentRequest<unknown>): AgentAsk => ({
		role: request.role,
		prompt: request.prompt,
		output: request.output,
		...(request.checkout !== undefined && { checkout: request.checkout }),
		...(request.tools !== undefined && { tools: request.tools.map((tool) => tool.name) }),
		...(request.scope !== undefined && { scope: request.scope }),
	});
	/** Name the agent for the live view of the Run, before its session starts. */
	const announce = (key: string, request: AgentRequest<unknown>) => {
		const live: LiveAgent = {
			run: runName,
			key,
			role: request.role,
			...(!request.workspace && {
				ask: {
					role: request.role,
					output: { name: request.output.name },
					...(request.checkout !== undefined && { checkout: request.checkout }),
					...(request.tools !== undefined && { tools: request.tools.map((tool) => tool.name) }),
				},
			}),
		};
		return writeRecord(prs, run, instance, liveAgentKey(`${runName}/${key}`), live as unknown as Json);
	};
	return {
		runName,
		paidBy: options.paidBy,
		async agent(key, request) {
			await announce(key, request);
			let answer;
			if (request.workspace) {
				// A Steward round: its Model role, instructions and turn limit reach the model of its session through this record.
				await writeRecord(prs, run, instance, agentAskedKey(`${runName}/${key}`), {
					role: request.role,
					instructions: request.instructions,
					...(request.maxTurns !== undefined && { maxTurns: request.maxTurns }),
				});
				const { sandboxId, environment, scope } = request.workspace;
				const round = { instance, sandboxId, environment, scope, scopeKey: `${runName}/${key}/scope` };
				// The tools of the session find their round here, also after a restart.
				await writeRecord(prs, run, instance, roundKey(`${runName}/${key}`), round as unknown as Json);
				answer = await run(steward.run(instance, runName, key, { prompt: request.prompt, round }));
			} else {
				answer = await run(agents.run(instance, runName, key, ask(request)));
			}
			if (answer.value === undefined) {
				const told = await toldOf(key);
				errors.set(key, told.stop?.reason === "model-error" ? told.stop.error : undefined);
				await stopOnAnswer(options.paidBy, options.models, told);
			}
			return answer.value as never;
		},
		async agentWithin(key, request, budget) {
			// The Model role and the cost budget reach the model of the agent through this record. The time budget runs
			// from the first call, so the start stays the same after a restart.
			await announce(key, request);
			const asked = `${runName}/${key}`;
			const kept = (await readRecord(prs, run, instance, agentAskedKey(asked), legacy)) as { startedAt?: number } | null;
			const startedAt = kept?.startedAt ?? options.now();
			if (kept?.startedAt === undefined) {
				await writeRecord(prs, run, instance, agentAskedKey(asked), { role: request.role, costUsd: budget.costUsd, instructions: request.instructions, ...(request.maxTurns !== undefined && { maxTurns: request.maxTurns }), startedAt });
			}
			const answer = await run(
				agents.run(instance, runName, key, {
					...ask(request),
					deadline: { at: startedAt + budget.timeMs, now: options.now },
				}),
			);
			if (answer.over !== undefined) return { value: undefined, stopped: answer.over, costUsd: 0 };
			if (answer.value === undefined) {
				const told = await toldOf(key);
				errors.set(key, told.stop?.reason === "model-error" ? told.stop.error : undefined);
				if (told.stop?.reason === "budget") return { value: undefined, stopped: "cost", costUsd: told.stop.costUsd };
				await stopOnAnswer(options.paidBy, options.models, told);
			}
			return { value: answer.value as never, costUsd: 0 };
		},
		releaseWorkspace: (sandboxId) => steward.release(sandboxId),
		readRecord: (key) => readRecord(prs, run, instance, key, legacy),
		writeRecord: (key, value) => writeRecord(prs, run, instance, key, value),
		async updateRecord(key, change) {
			const value = change(await readRecord(prs, run, instance, key, legacy));
			await writeRecord(prs, run, instance, key, value);
			return value;
		},
		now: options.now,
		async events() {
			options.taken.count = options.inbox.length;
			return structuredClone([...options.inbox]) as Json[];
		},
		agentError: async (key) => errors.get(key),
	};
}

/** What the session of an agent told its Run on the aggregate: a 402 (`RefusePayment`), and why it stopped (`AgentStopped`). */
interface AgentTold {
	readonly refused: boolean;
	readonly stop: AgentStop | undefined;
}

/**
 * Stop the Run when an agent ended with no output for one of these reasons: a response
 * reached a Spend limit, the provider rejected the Personal sign-in that pays, or the provider refused a call with 402.
 * The session told the Run the 402 with `RefusePayment` and the other stops with `AgentStopped`.
 */
export async function stopOnAnswer(paidBy: PaidBy, models: InstanceModels, told: AgentTold): Promise<void> {
	// The Spend check of the session could not read the Forge: the Run stops, and the next event starts it again.
	if (told.stop?.reason === "forge") throw forgeErrorOfStop(told.stop);
	if (told.stop?.reason === "spend") throw new SpendLimitReached(told.stop.stop);
	// A model call that a rejected refresh failed sets the Member's state to needs-reconnect: the Run ends.
	if (paidBy.type === "personal") {
		const signIn = await models.personalSignIns?.read(paidBy.login).catch(() => undefined);
		if (signIn?.state === "needs-reconnect") throw new PersonalSignInRejected(paidBy);
	}
	if (told.refused) throw new ModelPaymentRefused();
}

/** What a step gave: the next step and its state, or the end of the Run. `stopped`: a Spend limit or a refused payment ended it. */
type StepOutcome =
	| { readonly next: string; readonly state: Json; readonly sleep?: { readonly until?: number } }
	| { readonly end: "done" | "failed" | "stopped" };

function outcomeOf(result: StepResult<Json>): StepOutcome {
	if ("done" in result) return { end: "done" };
	return { next: result.next, state: result.state, ...(result.sleep && { sleep: result.sleep.until === undefined ? {} : { until: result.sleep.until } }) };
}

/**
 * Run one step: a transient error runs it again, up to `STEP_ATTEMPTS` times in all. When it
 * still fails, `fail` completes what the Run owns on the Forge, and the Run ends as failed. Without access to the
 * Forge, the Run ends and the next event starts it again. A limit that can lift later (a monthly Spend limit, a 402)
 * pauses a workflow that can pause, such as a Steward session; it stops any other Run.
 */
export async function runStep(
	workflow: Workflow<Json, Json>,
	input: Json,
	state: Json,
	phase: string,
	run: RunContext,
	host: Pick<RunInstance, "log" | "models" | "spend" | "mySignInUrl">,
): Promise<StepOutcome> {
	const { log } = host;
	const step = workflow.steps[phase];
	if (!step) {
		log(`Run ${run.runName}: the workflow ${workflow.name} has no step ${phase}`);
		return { end: "failed" };
	}
	const spend = workflow.spend;
	const stopRun = async (stop: RunStop): Promise<StepOutcome> => {
		// `stop` and `pause` write to the Forge: an error there fails the Run, as a failed step does.
		try {
			if (stop.pausable && spend?.pause) return outcomeOf(await spend.pause(input, state, run, stop));
			await spend?.stop(input, state, run, stop);
		} catch (error) {
			log(`Run ${run.runName}: the stop at the step ${phase} failed`, error);
			return { end: "failed" };
		}
		return { end: "stopped" };
	};
	// A Run that nothing pays for does only its first step (the Review creates its Check there), then ends.
	if (spend && phase !== workflow.start && run.paidBy.type === "none") return stopRun(notPaidStop(run.paidBy, host.mySignInUrl));
	// The Spend limits count only what the Instance pays: they apply when a model call can go to the Instance Credential.
	const limited = Boolean(spend && !spend.free?.includes(phase) && host.models.instanceMayPay(run.paidBy, spend.roles(input)));
	for (let attempt = 1; ; attempt++) {
		try {
			// The Spend check can read the Repo config. When the Forge fails, the check fails as the step does.
			const limit = limited ? await host.spend.check(spend!.account(input)) : undefined;
			// A Steward session pauses at a monthly limit; the Review and the Classifiers stop.
			if (limit) return stopRun(spendStop(limit));
			return outcomeOf(await step(input, state, run));
		} catch (error) {
			// A Spend limit, a 402 or a rejected Personal sign-in stops the Run: the step does not run again.
			if (error instanceof RunStopError && spend) return stopRun(error.runStop(host.mySignInUrl));
			if (error instanceof ForgeAccessError) {
				log(`${error.message}. The Run stopped; the next event starts it again.`);
				return { end: "failed" };
			}
			if (workflow.fail && attempt < STEP_ATTEMPTS && isTransientError(error)) {
				log(`Run ${run.runName}: the step ${phase} failed, and runs again`, error);
				await new Promise((resolve) => setTimeout(resolve, STEP_RETRY_DELAYS_MS[attempt - 1]));
				continue;
			}
			log(`Run ${run.runName}: the step ${phase} failed`, error);
			try {
				await workflow.fail?.(input, state, run, error);
			} catch (failure) {
				log(`Run ${run.runName}: the fail handler of ${workflow.name} failed`, failure);
			}
			return { end: "failed" };
		}
	}
}

/**
 * Carries out the steps of each Run: one step for each event that records the step before it. A step that sleeps
 * schedules the command that wakes its Run at the end of the sleep, and the next step runs when the Run woke. The
 * scheduled command is durable, so a Run that sleeps across a restart wakes at its time. A signal that wakes a sleeping
 * Run runs its next step at once.
 */
export class RunSteps extends Domain.Policy("RunSteps", {
	from: PullRequest,
	on: [RunStarted, StepRecorded, RunWoke, RunSignalled],
	// The steps of one key run in order, one at a time, in one object on one node (see `stepKey`).
	key: Schema.String,
	keyOf: {
		RunStarted: ({ source, event }) => stepKey(source.id, event.run),
		StepRecorded: ({ source, event }) => stepKey(source.id, event.run),
		RunWoke: ({ source, event }) => stepKey(source.id, event.run),
		RunSignalled: ({ source, event }) => stepKey(source.id, event.run),
	},
}) {}

/**
 * The key whose steps run one at a time. Each Run has its own key, so the Runs of one pull request run side by side.
 * The Approvals Runs of one pull request (`owner/repo#n/approvals/...`) share one key: two evaluations of a pull
 * request never run at the same time, on any node of the pool, so neither writes a Check over the newer result.
 */
export function stepKey(aggregate: string, run: string): string {
	return /#\d+\/approvals\//.test(run) ? `${aggregate}:approvals` : `${aggregate}:${run}`;
}

export const RunStepsLive = Layer.unwrap(
	Effect.gen(function* () {
		// A step stops when the program stops, as it does when its process ends: the trigger comes again on the next boot.
		const stopped = yield* Deferred.make<void>();
		yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
		return RunSteps.toLayer(
	Effect.gen(function* () {
		const prs = yield* PullRequest;
		const instances = yield* RunInstances;
		const agents = yield* ReviewAgents;
		const steward = yield* StewardAgents;
		const legacy = yield* LegacyRecords;
		return ({ source, event }) =>
			Effect.gen(function* () {
				const instance = instanceOfKey(source.id);
				if (instance === undefined) return;
				const host = yield* instances.of(instance);
				const runName = event.run;
				const steps = event._tag === "RunStarted" ? 0 : event.steps;
				// A signal to a Run that is awake waits in the inbox: the next step takes it.
				if (event._tag === "RunSignalled" && !event.woke) return;
				if (event._tag === "StepRecorded" && event.sleep !== undefined) {
					// An event that came while the step ran wakes the Run at once.
					const pending = (yield* prs.get(source.id)).runs[runName]?.inbox ?? [];
					if (pending.length > 0) {
						yield* prs.send(new WakeRun({ pullRequest: source.id, run: runName, steps }));
						return;
					}
					// The Run sleeps: a sleep with an end wakes at that time. The command id names the sleep, so a trigger
					// that comes again schedules nothing new.
					const until = event.sleep.until;
					if (until !== undefined) {
						yield* prs.schedule(new WakeRun({ pullRequest: source.id, run: runName, steps }), {
							at: DateTime.makeUnsafe(until),
							commandId: `wake/${runName}/${steps}`,
						});
					}
					return;
				}
				const found = (yield* prs.get(source.id)).runs[runName];
				// A trigger that comes again, for a step that was recorded or a Run that ended, does nothing.
				if (found === undefined || found.status !== "running" || found.steps !== steps || found.sleep !== undefined) return;
				const workflow = host.workflows.get(found.workflow) as Workflow<Json, Json> | undefined;
				if (workflow === undefined) {
					host.log(`Run ${runName}: no workflow ${found.workflow} on this Instance`);
					return;
				}
				const context = yield* Effect.context<RuntimeContext>();
				const input = structuredClone(found.input) as Json;
				const state = steps === 0 ? workflow.initial(input) : (structuredClone(found.state) as Json);
				const taken = { count: 0 };
				const run = runContext({
					instance,
					runName,
					paidBy: (found.paidBy as PaidBy | null) ?? INSTANCE_PAYS,
					models: host.models,
					prs,
					agents,
					steward,
					run: (effect) => Effect.runPromiseWith(context)(effect),
					legacy,
					now: host.now,
					inbox: (found.inbox ?? []) as readonly Json[],
					taken,
				});
				const outcome = yield* Effect.promise(() => runStep(workflow, input, state, found.phase, run, host));
				const pullRequest = source.id;
				const command =
					"end" in outcome
						? new EndRun({ pullRequest, run: runName, steps, outcome: outcome.end, at: host.now() })
						: new RecordStep({
								pullRequest,
								run: runName,
								steps,
								phase: outcome.next,
								state: outcome.state,
								taken: taken.count,
								...(outcome.sleep !== undefined && { sleep: outcome.sleep }),
							});
				yield* prs.send(command).pipe(Effect.catchTag("StaleStep", () => Effect.void));
			}).pipe(
				Effect.catchCause((cause) => Effect.sync(() => console.error(`Run ${event.run} of ${source.id}: a step failed`, cause))),
				Effect.raceFirst(Deferred.await(stopped)),
			);
	}),
		);
	}),
);

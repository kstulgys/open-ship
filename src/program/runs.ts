// The Runs of the Instance program. A Run of a Durable workflow (`defineWorkflow`) starts with a command to the pull
// request aggregate, and the RunSteps policy carries out its steps: it runs the step that the aggregate names, then
// records the next step and its state there. A policy runs at least once, so a step that a restart cuts off runs again,
// as a step of the old runtime does. Each step stays idempotent, and an agent session answers a repeated request from
// what it stored.
//
// A step can sleep, as a Steward session does between its events. The aggregate keeps the sleep. A signal puts an event
// in the inbox of the Run and wakes it, and a WakeRun command that the policy schedules wakes it at its time.
import * as Domain from "@alchemy.run/domain";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
	type DurableRuntime,
	type Json,
	ModelPaymentRefused,
	notPaidStop,
	PersonalSignInRejected,
	type RunContext,
	RunStopError,
	type RunStop,
	type SignalRunResult,
	type StartRunResult,
	SpendLimitReached,
	spendStop,
	type StepResult,
	type Workflow,
} from "../durable/durable.ts";
import { type InstanceModels, INSTANCE_PAYS, isPaymentRequired, type PaidBy } from "../models/models.ts";
import type { SpendGuard, SpendStop } from "../spend/spend.ts";
import { ForgeAccessError, isTransientError } from "../shared/errors.ts";
import { type InstanceId, instanceOfKey, objectKey } from "./instance-id.ts";
import {
	EndRun,
	latestRun,
	PullRequest,
	pullRequestOf,
	RecordStep,
	RunSignalled,
	RunStarted,
	RunWoken,
	SignalRun,
	StartRun,
	startBlocked,
	StepRecorded,
	WakeRun,
	WriteRecord,
} from "./pull-request.ts";
import { ClaimRequest, RequestClaims, requestClaimsId } from "./request-claims.ts";
import { ReviewAgents } from "./review-agents.ts";
import { StewardAgents } from "./steward-agent.ts";

/** How many times a step runs before its transient error fails the Run, and the wait before each retry: as the old runtime. */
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
type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;

/** The pull request aggregate of a record key or a Run name. */
function pullRequestIdOf(instance: InstanceId, key: string): string {
	const id = pullRequestOf(instance, key);
	if (id === undefined) throw new Error(`The key ${JSON.stringify(key)} names no pull request`);
	return id;
}

/**
 * The aggregate that holds a record: the pull request that the key starts with, or, for a key of a whole Repo (such as
 * `owner/repo/steward-sessions`), an aggregate of the Repo with the id `<Instance id>/owner/repo`.
 */
function recordHolderOf(instance: InstanceId, key: string): string {
	const pullRequest = pullRequestOf(instance, key);
	if (pullRequest !== undefined) return pullRequest;
	const repo = /^([^/#@\s]+\/[^/#@\s]+)(?:[/@]|$)/.exec(key);
	if (repo === null) throw new Error(`The key ${JSON.stringify(key)} names no pull request and no Repo`);
	return objectKey(instance, repo[1]!);
}

async function readRecord(prs: PullRequests, run: RunPromise, instance: InstanceId, key: string): Promise<Json> {
	const state = await run(prs.get(recordHolderOf(instance, key)));
	return (structuredClone(state.records[key]) as Json | undefined) ?? null;
}

async function writeRecord(prs: PullRequests, run: RunPromise, instance: InstanceId, key: string, value: Json): Promise<void> {
	await run(prs.send(new WriteRecord({ pullRequest: recordHolderOf(instance, key), key, value })));
}

/** The records of the Runs of an Instance: each key starts with the pull request it belongs to. */
export function runRecords(prs: PullRequests, run: RunPromise, instance: InstanceId) {
	return {
		read: (key: string) => readRecord(prs, run, instance, key),
		write: (key: string, value: Json) => writeRecord(prs, run, instance, key, value),
		async update(key: string, change: (value: Json) => Json): Promise<Json> {
			const value = change(await readRecord(prs, run, instance, key));
			await writeRecord(prs, run, instance, key, value);
			return value;
		},
	};
}

/**
 * The part of the Durable runtime that starts Runs, signals them and reads and writes records, for the modules that
 * start a Review or a Steward session. Listing and watching Runs belong to the dashboard, which is not on the Instance
 * program yet, and throw.
 */
export function runHost(options: {
	readonly instance: InstanceId;
	readonly prs: PullRequests;
	readonly models: InstanceModels;
	readonly run: RunPromise;
	/** The request claims of the Instance. Without them, `claimRequest` throws. */
	readonly claims?: Claims;
}): DurableRuntime {
	const { instance, prs, models, run, claims } = options;
	const missing = (name: string) => () => {
		throw new Error(`${name} is not on the Instance program yet`);
	};
	return {
		async startRun(workflow, request) {
			const roles = workflow.spend?.roles(request.input) ?? [];
			const paidBy = await models.paidBy(request.payer, roles);
			const pullRequest = pullRequestIdOf(instance, request.name);
			const again = request.again ?? "never";
			if (request.spendStopped && models.instanceMayPay(paidBy, roles)) {
				// A request that starts nothing never checks the Spend, so it never says that a Spend limit stopped it.
				const blocked = startBlocked(await run(prs.get(pullRequest)), { ...request, again });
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
		async signalRun(name, requestId, event) {
			const pullRequest = pullRequestIdOf(instance, name);
			const state = await run(prs.get(pullRequest));
			if (state.runs[latestRun(state, name)]?.status !== "running") return "no-run";
			const receipt = await run(prs.send(new SignalRun({ pullRequest, name, requestId, event })));
			return (receipt.reply.delivered ? "delivered" : "duplicate-request") satisfies SignalRunResult;
		},
		async claimRequest(requestId) {
			if (!claims) throw new Error("claimRequest is not on the Instance program yet");
			const receipt = await run(claims.send(new ClaimRequest({ claims: requestClaimsId(instance), requestId })));
			return receipt.reply.claimed;
		},
		readRecord: (key) => readRecord(prs, run, instance, key),
		writeRecord: (key, value) => writeRecord(prs, run, instance, key, value),
		listRuns: missing("listRuns"),
		watchRun: missing("watchRun"),
		close: async () => {},
	};
}

/**
 * The Run context that a step gets: its agents run as sessions of the Review agents or of the Steward, its records are
 * on the aggregate, and its events come from the inbox of the Run.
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
	readonly now: () => number;
	/** The events in the inbox of the Run when the step started. */
	readonly inbox: readonly Json[];
	/** How many events of the inbox the step took: `events()` takes all of them. */
	readonly taken: { count: number };
}): RunContext {
	const { instance, runName, prs, agents, steward, run } = options;
	const records = runRecords(prs, run, instance);
	const errors = new Map<string, string | undefined>();
	return {
		runName,
		paidBy: options.paidBy,
		async agent(key, request) {
			let answer;
			if (request.workspace) {
				// The round's own Model role and instructions reach the model of its session through this record.
				await records.write(`${runName}/${key}/agent`, { role: request.role, instructions: request.instructions });
				const { sandboxId, environment, scope } = request.workspace;
				answer = await run(
					steward.run(instance, runName, key, {
						prompt: request.prompt,
						round: { instance, sandboxId, environment, scope, scopeKey: `${runName}/${key}/scope` },
					}),
				);
			} else {
				answer = await run(
					agents.run(instance, runName, key, {
						role: request.role,
						prompt: request.prompt,
						output: request.output,
						...(request.checkout !== undefined && { checkout: request.checkout }),
					}),
				);
			}
			errors.set(key, answer.error);
			if (answer.value === undefined) await stopOnAnswer(options.paidBy, options.models, answer);
			return answer.value as never;
		},
		releaseWorkspace: (sandboxId) => steward.release(sandboxId),
		readRecord: records.read,
		writeRecord: records.write,
		updateRecord: records.update,
		now: options.now,
		async events() {
			options.taken.count = options.inbox.length;
			return structuredClone([...options.inbox]) as Json[];
		},
		agentWithin: () => Promise.reject(new Error("A budgeted agent is not on the Instance program yet")),
		agentError: async (key) => errors.get(key),
	};
}

/**
 * Stop the Run when an agent ended with no output for a reason that a Run of the old runtime stopped at: a response
 * reached a Spend limit, the provider rejected the Personal sign-in that pays, or the provider refused a call with 402.
 */
async function stopOnAnswer(paidBy: PaidBy, models: InstanceModels, answer: { readonly error: string | undefined; readonly stopped?: SpendStop }): Promise<void> {
	if (answer.stopped) throw new SpendLimitReached(answer.stopped);
	// A model call that a rejected refresh failed sets the Member's state to needs-reconnect: the Run ends.
	if (paidBy.type === "personal") {
		const signIn = await models.personalSignIns?.read(paidBy.login).catch(() => undefined);
		if (signIn?.state === "needs-reconnect") throw new PersonalSignInRejected(paidBy);
	}
	if (answer.error !== undefined && isPaymentRequired(answer.error)) throw new ModelPaymentRefused();
}

/**
 * What a step gave: the next step, its state and the sleep before it, or the end of the Run. `stopped`: a Spend limit
 * or a refused payment ended it.
 */
type StepOutcome =
	| { readonly next: string; readonly state: Json; readonly sleep?: { readonly until: number | null } }
	| { readonly end: "done" | "failed" | "stopped" };

function outcomeOf(result: StepResult<Json>): StepOutcome {
	if ("done" in result) return { end: "done" };
	return { next: result.next, state: result.state, ...(result.sleep && { sleep: { until: result.sleep.until ?? null } }) };
}

/**
 * Run one step, as the old runtime does: a transient error runs it again, up to `STEP_ATTEMPTS` times in all. When it
 * still fails, `fail` completes what the Run owns on the Forge, and the Run ends as failed. Without access to the
 * Forge, the Run ends and the next event starts it again. A limit that can lift later (a monthly Spend limit, a 402)
 * pauses a workflow that can pause, such as a Steward session; it stops any other Run.
 */
async function runStep(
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
			log("Durable runtime report", error);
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
				log("Durable runtime report", error);
				await new Promise((resolve) => setTimeout(resolve, STEP_RETRY_DELAYS_MS[attempt - 1]));
				continue;
			}
			log("Durable runtime report", error);
			try {
				await workflow.fail?.(input, state, run, error);
			} catch (failure) {
				log("Durable runtime report", failure);
			}
			return { end: "failed" };
		}
	}
}

/** Carries out the steps of each Run: one step for each event that records the step before it, signals or wakes the Run. */
export class RunSteps extends Domain.Policy("RunSteps", {
	from: PullRequest,
	on: [RunStarted, StepRecorded, RunSignalled, RunWoken],
	// The steps of one Run run in order, one at a time. Runs of one pull request run side by side, as they did before.
	key: Schema.String,
	keyOf: {
		RunStarted: ({ source, event }) => `${source.id}:${event.run}`,
		StepRecorded: ({ source, event }) => `${source.id}:${event.run}`,
		RunSignalled: ({ source, event }) => `${source.id}:${event.run}`,
		RunWoken: ({ source, event }) => `${source.id}:${event.run}`,
	},
}) {}

export const RunStepsLive = RunSteps.toLayer(
	Effect.gen(function* () {
		const prs = yield* PullRequest;
		const instances = yield* RunInstances;
		const agents = yield* ReviewAgents;
		const steward = yield* StewardAgents;
		return ({ source, event }) =>
			Effect.gen(function* () {
				const instance = instanceOfKey(source.id);
				if (instance === undefined) return;
				const host = yield* instances.of(instance);
				const runName = event.run;
				const found = (yield* prs.get(source.id)).runs[runName];
				if (found === undefined || found.status !== "running") return;
				const steps = found.steps;
				// A trigger that comes again, for a step that was recorded or a Run that ended, does nothing.
				if ((event._tag === "RunStarted" && steps !== 0) || (event._tag === "StepRecorded" && event.steps !== steps)) return;
				if (event._tag === "RunWoken" && event.steps !== steps) return;
				const inbox = (found.inbox ?? []) as readonly Json[];
				const sleep = found.sleep ?? null;
				if (sleep === null) {
					// An event for a Run that does not sleep waits in the inbox: the next step takes it.
					if (event._tag === "RunSignalled" || event._tag === "RunWoken") return;
				} else if (inbox.length === 0 && !(sleep.until !== null && host.now() >= sleep.until)) {
					// The Run sleeps, and nothing wakes it yet: at its time, WakeRun does.
					if (event._tag === "StepRecorded" && sleep.until !== null) {
						yield* prs.schedule(new WakeRun({ pullRequest: source.id, run: runName, steps }), {
							after: Duration.millis(Math.max(0, sleep.until - host.now())),
							commandId: `wake:${runName}:${steps}`,
						});
					}
					return;
				}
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
					now: host.now,
					inbox,
					taken,
				});
				const outcome = yield* Effect.promise(() => runStep(workflow, input, state, found.phase, run, host));
				const pullRequest = source.id;
				const command =
					"end" in outcome
						? new EndRun({ pullRequest, run: runName, steps, outcome: outcome.end })
						: new RecordStep({
								pullRequest,
								run: runName,
								steps,
								phase: outcome.next,
								state: outcome.state,
								taken: taken.count,
								...(outcome.sleep && { sleep: outcome.sleep }),
							});
				yield* prs.send(command).pipe(Effect.catchTag("StaleStep", () => Effect.void));
			}).pipe(
				Effect.catchCause((cause) => Effect.sync(() => console.error(`Run ${event.run} of ${source.id}: a step failed`, cause))),
			);
	}),
);

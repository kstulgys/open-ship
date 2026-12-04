// The Runs of the Instance program. A Run of a Durable workflow (`defineWorkflow`) starts with a command to the pull
// request aggregate, and the RunSteps policy carries out its steps: it runs the step that the aggregate names, then
// records the next step and its state there. A policy runs at least once, so a step that a restart cuts off runs again,
// as a step of the old runtime does. Each step stays idempotent, and an agent session answers a repeated request from
// what it stored.
import * as Domain from "@alchemy.run/domain";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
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
	type StartRunResult,
	SpendLimitReached,
	spendStop,
	type Workflow,
} from "../durable/durable.ts";
import { type InstanceModels, INSTANCE_PAYS, isPaymentRequired, type PaidBy } from "../models/models.ts";
import type { SpendGuard, SpendStop } from "../spend/spend.ts";
import { ForgeAccessError, isTransientError } from "../shared/errors.ts";
import { type InstanceId, instanceOfKey } from "./instance-id.ts";
import { EndRun, PullRequest, pullRequestOf, RecordStep, RunStarted, StartRun, startBlocked, StepRecorded, WriteRecord } from "./pull-request.ts";
import { ReviewAgents } from "./review-agents.ts";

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
type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;

/** The pull request aggregate of a record key or a Run name. */
function pullRequestIdOf(instance: InstanceId, key: string): string {
	const id = pullRequestOf(instance, key);
	if (id === undefined) throw new Error(`The key ${JSON.stringify(key)} names no pull request`);
	return id;
}

async function readRecord(prs: PullRequests, run: RunPromise, instance: InstanceId, key: string): Promise<Json> {
	const state = await run(prs.get(pullRequestIdOf(instance, key)));
	return (structuredClone(state.records[key]) as Json | undefined) ?? null;
}

async function writeRecord(prs: PullRequests, run: RunPromise, instance: InstanceId, key: string, value: Json): Promise<void> {
	await run(prs.send(new WriteRecord({ pullRequest: pullRequestIdOf(instance, key), key, value })));
}

/**
 * The part of the Durable runtime that starts Runs and reads and writes records, for the modules that start a Review.
 * The other methods belong to Agents that are not on the Instance program yet, and throw.
 */
export function runHost(options: {
	readonly instance: InstanceId;
	readonly prs: PullRequests;
	readonly models: InstanceModels;
	readonly run: RunPromise;
}): DurableRuntime {
	const { instance, prs, models, run } = options;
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
		readRecord: (key) => readRecord(prs, run, instance, key),
		writeRecord: (key, value) => writeRecord(prs, run, instance, key, value),
		signalRun: missing("signalRun"),
		claimRequest: missing("claimRequest"),
		listRuns: missing("listRuns"),
		watchRun: missing("watchRun"),
		close: async () => {},
	};
}

/** The Run context that a step gets: its agents run as sessions of the Review agents, its records are on the aggregate. */
function runContext(options: {
	readonly instance: InstanceId;
	readonly runName: string;
	readonly paidBy: PaidBy;
	readonly models: InstanceModels;
	readonly prs: PullRequests;
	readonly agents: Context.Service.Shape<typeof ReviewAgents>;
	readonly run: RunPromise;
	readonly now: () => number;
}): RunContext {
	const { instance, runName, prs, agents, run } = options;
	const errors = new Map<string, string | undefined>();
	return {
		runName,
		paidBy: options.paidBy,
		async agent(key, request) {
			const answer = await run(
				agents.run(instance, runName, key, {
					role: request.role,
					prompt: request.prompt,
					output: request.output,
					...(request.checkout !== undefined && { checkout: request.checkout }),
				}),
			);
			errors.set(key, answer.error);
			if (answer.value === undefined) await stopOnAnswer(options.paidBy, options.models, answer);
			return answer.value as never;
		},
		releaseWorkspace() {},
		readRecord: (key) => readRecord(prs, run, instance, key),
		writeRecord: (key, value) => writeRecord(prs, run, instance, key, value),
		async updateRecord(key, change) {
			const value = change(await readRecord(prs, run, instance, key));
			await writeRecord(prs, run, instance, key, value);
			return value;
		},
		now: options.now,
		events: async () => [],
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

/** What a step gave: the next step and its state, or the end of the Run. `stopped`: a Spend limit or a refused payment ended it. */
type StepOutcome = { readonly next: string; readonly state: Json } | { readonly end: "done" | "failed" | "stopped" };

/**
 * Run one step, as the old runtime does: a transient error runs it again, up to `STEP_ATTEMPTS` times in all. When it
 * still fails, `fail` completes what the Run owns on the Forge, and the Run ends as failed. Without access to the
 * Forge, the Run ends and the next event starts it again.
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
		// `stop` writes to the Forge: an error there fails the Run, as a failed step does.
		try {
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
			// A Steward session pauses at a monthly limit; the Review and the Classifiers stop. Ticket 06 adds the pause.
			if (limit) return stopRun(spendStop(limit));
			const result = await step(input, state, run);
			return "done" in result ? { end: "done" } : { next: result.next, state: result.state };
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

/** Carries out the steps of each Run: one step for each event that records the step before it. */
export class RunSteps extends Domain.Policy("RunSteps", {
	from: PullRequest,
	on: [RunStarted, StepRecorded],
	// The steps of one Run run in order, one at a time. Runs of one pull request run side by side, as they did before.
	key: Schema.String,
	keyOf: {
		RunStarted: ({ source, event }) => `${source.id}:${event.run}`,
		StepRecorded: ({ source, event }) => `${source.id}:${event.run}`,
	},
}) {}

export const RunStepsLive = RunSteps.toLayer(
	Effect.gen(function* () {
		const prs = yield* PullRequest;
		const instances = yield* RunInstances;
		const agents = yield* ReviewAgents;
		return ({ source, event }) =>
			Effect.gen(function* () {
				const instance = instanceOfKey(source.id);
				if (instance === undefined) return;
				const host = yield* instances.of(instance);
				const runName = event.run;
				const steps = event._tag === "RunStarted" ? 0 : event.steps;
				const found = (yield* prs.get(source.id)).runs[runName];
				// A trigger that comes again, for a step that was recorded or a Run that ended, does nothing.
				if (found === undefined || found.status !== "running" || found.steps !== steps) return;
				const workflow = host.workflows.get(found.workflow) as Workflow<Json, Json> | undefined;
				if (workflow === undefined) {
					host.log(`Run ${runName}: no workflow ${found.workflow} on this Instance`);
					return;
				}
				const context = yield* Effect.context<RuntimeContext>();
				const input = structuredClone(found.input) as Json;
				const state = steps === 0 ? workflow.initial(input) : (structuredClone(found.state) as Json);
				const run = runContext({
					instance,
					runName,
					paidBy: (found.paidBy as PaidBy | null) ?? INSTANCE_PAYS,
					models: host.models,
					prs,
					agents,
					run: (effect) => Effect.runPromiseWith(context)(effect),
					now: host.now,
				});
				const outcome = yield* Effect.promise(() => runStep(workflow, input, state, found.phase, run, host));
				const pullRequest = source.id;
				const command =
					"end" in outcome
						? new EndRun({ pullRequest, run: runName, steps, outcome: outcome.end })
						: new RecordStep({ pullRequest, run: runName, steps, phase: outcome.next, state: outcome.state });
				yield* prs.send(command).pipe(Effect.catchTag("StaleStep", () => Effect.void));
			}).pipe(
				Effect.catchCause((cause) => Effect.sync(() => console.error(`Run ${event.run} of ${source.id}: a step failed`, cause))),
			);
	}),
);

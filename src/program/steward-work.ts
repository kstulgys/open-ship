// The Steward sessions on the Domain model. The StewardSession aggregate is a state machine. The StewardWork policy
// starts one short saga for each step that the status of a session names: StewardLook (the start and `look`),
// StewardRound (a round), StewardUpdate (a base branch merge with no model call) and StewardEnd. Each saga runs its step
// in one activity, with the step code of the Steward engine, and reports the outcome with `RecordStewardStep`. A
// session that waits gets scheduled deadlines: `EndIdleStewardSession` after 7 days with no activity, and
// `RecheckStewardMergeable` while the Forge computes whether the pull request conflicts. A monthly Spend limit or an
// HTTP 402 pauses a session: the step gives `wait` with the work marked paused, and the next event starts a `look`.
//
// This module also gives the Steward engine its `StewardSessions` port, and gives the session models, the tools and the
// dashboard what the aggregate holds.
import * as Domain from "@alchemy.run/domain";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import { Activity } from "effect/workflow";
import { type PullRequestRef, repoFullName } from "../forge/forge.ts";
import { mappedRole, type ModelRoleName } from "../instance-config/instance-config.ts";
import { type InstanceModels, type PaidBy } from "../models/models.ts";
import type { Json } from "../shared/json.ts";
import { Forge, forgeOf } from "../forge/forge.external.ts";
import { notPaidStop, RunStopError, type RunStop, spendStop } from "../runs/stops.ts";
import { errorText, ForgeAccessError, isTransientError } from "../shared/errors.ts";
import type { SpendGuard } from "../spend/spend.ts";
import { phaseOf, type StepOutcome, type StewardWork as Work } from "../steward/session-state.ts";
import type { StewardInput, StewardPhase, StewardRun, StewardSessions, StewardStepResult, StewardSteps } from "../steward/steward.ts";
import { stewardRunName } from "../steward/steward.ts";
import type { SetupScriptRun } from "../steward/setup-record.ts";
import { type AgentStop, stopOnAnswer } from "./agent-stop.ts";
import { type InstanceId, instanceOfKey } from "./instance-id.ts";
import { pullRequestOf } from "./pull-request.ts";
import type { RunList } from "./run-list.ts";
import { gatedRun, HostStoppedError, HostStops, retryStep, type StepAttempt, stopGate, TransientStepError, untilStopped } from "./saga-runs.ts";
import { type RoundAs, StewardAgents } from "./steward-agent.ts";
import {
	ClaimStewardRerun,
	EndIdleStewardSession,
	RecheckStewardMergeable,
	RecordStewardRound,
	RecordStewardSetupScript,
	ReleaseStewardRerun,
	RefuseStewardRoundPayment,
	type RoundScope,
	StartStewardSession,
	StewardSession,
	StewardSessionStarted,
	type StewardSessionState,
	StewardSessionWoke,
	StewardStepRecorded,
	StopStewardRoundAgent,
	UpdateStewardRoundScope,
	receiveEvent,
	recordStep,
	stewardSessionId,
} from "./steward-session.ts";
// A cycle with review-program.ts: the Instance runtimes are read only when a step runs.
import { InstanceRuntimes } from "./review-program.ts";

type Sessions = Context.Service.Shape<typeof StewardSession>;
type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;

/** The Run kind of a Steward session, as the dashboard and its URLs name it. */
export const STEWARD_KIND = "openship.steward";

/** Whether a session in this status runs: it takes events, and no new session starts. */
export function activeSession(status: StewardSessionState["status"]): boolean {
	return status !== "None" && status !== "Ended";
}

const StepInput = { session: Schema.String, number: Schema.Int, step: Schema.Int };

/** The start and the `look` step of a session: what it works on next. */
export class StewardLook extends Domain.Saga("StewardLook", { key: Schema.String, input: StepInput }) {}
/** One round: the Steward model fixes the pull request in a fresh Sandbox. */
export class StewardRound extends Domain.Saga("StewardRound", { key: Schema.String, input: StepInput }) {}
/** A merge of the base branch into a head branch that is behind it, with no model call. */
export class StewardUpdate extends Domain.Saga("StewardUpdate", { key: Schema.String, input: StepInput }) {}
/** The end of a session: the labels go, and a comment says why it ended. */
export class StewardEnd extends Domain.Saga("StewardEnd", { key: Schema.String, input: StepInput }) {}

/** Each step of a session that changes its status starts the saga of the next step, or arms the deadlines of a wait. */
export class StewardWork extends Domain.Policy("StewardWork", {
	from: StewardSession,
	on: [StewardSessionStarted, StewardStepRecorded, StewardSessionWoke],
}) {}

/**
 * Carry a session on from its status: start the saga of the step that runs (a saga of the same key runs once), or arm
 * the deadlines of a session that waits (a deadline of the same command id is armed once). Also used at a boot of the
 * in-memory test host, which does not deliver again an event whose policy run a stop cut off.
 */
export const sessionDriver = Effect.gen(function* () {
	const sessions = yield* StewardSession;
	const look = yield* StewardLook;
	const round = yield* StewardRound;
	const update = yield* StewardUpdate;
	const end = yield* StewardEnd;
	return (id: string) =>
	Effect.gen(function* () {
		const state = yield* sessions.get(id);
		const input = { session: id, number: state.session, step: state.step };
		const key = (kind: string) => `${id}/${state.session}/${kind}/${state.step}`;
		switch (state.status) {
			case "Looking":
				yield* look.start(key("look"), input);
				return;
			case "InRound":
				yield* round.start(key("round"), input);
				return;
			case "Updating":
				yield* update.start(key("update"), input);
				return;
			case "Ending":
				yield* end.start(key("end"), input);
				return;
			case "Watching":
			case "Paused": {
				const idle = new EndIdleStewardSession({ session: id, number: state.session, at: state.idleUntil });
				yield* sessions.schedule(idle, { at: DateTime.makeUnsafe(state.idleUntil), commandId: `${id}/${state.session}/idle` });
				if (state.status === "Watching" && state.recheckAt !== null) {
					const recheck = new RecheckStewardMergeable({ session: id, number: state.session, step: state.step });
					yield* sessions.schedule(recheck, { at: DateTime.makeUnsafe(state.recheckAt), commandId: `${id}/${state.session}/recheck/${state.step}` });
				}
				return;
			}
		}
	});
});

/** Carry on each session of `ids`: a boot of the in-memory test host calls it, as the durable host needs no such call. */
export const resumeStewardSessions = (ids: Iterable<string>) =>
	Effect.gen(function* () {
		const drive = yield* sessionDriver;
		for (const id of new Set(ids)) yield* drive(id);
	}).pipe(Effect.orDie);

const StewardWorkLive = StewardWork.toLayer(
	Effect.gen(function* () {
		const drive = yield* sessionDriver;
		return ({ source }) =>
			drive(source.id).pipe(
				Effect.catchCause((cause) => Effect.sync(() => console.error(`Steward session ${source.id}: the next step did not start`, cause))),
			);
	}),
);

/**
 * The saga of one step: one activity that runs the step, if the session still waits for it, and records its outcome.
 * The step reaches the Forge through the Forge External System. A transient error runs the activity again (`retryStep`).
 * A stop of the host suspends the activity, and its Promise code makes no more calls (`stopGate`). A boot runs the
 * activity again, and the step code is safe to run again.
 */
const stepHandler = Effect.gen(function* () {
	const sessions = yield* StewardSession;
	const runtimes = yield* InstanceRuntimes;
	const agents = yield* StewardAgents;
	const stops = yield* HostStops;
	const ops = yield* Forge;
	return ({ key, session, number, step }: { readonly key: string; readonly session: string; readonly number: number; readonly step: number }) =>
		retryStep("step", (attempt) =>
			Activity.make({
				name: "step",
				error: TransientStepError,
				execute: untilStopped(
					Effect.gen(function* () {
						const state = yield* Effect.orDie(sessions.get(session));
						if (state.session !== number || state.step !== step) return;
						const phase = phaseOf(state.status, state.step);
						const instance = instanceOfKey(session);
						if (phase === undefined || instance === undefined) return;
						const runtime = yield* Effect.orDie(runtimes.of(instance));
						const forge = stopGate(yield* forgeOf(instance, runtime.forge).pipe(Effect.provideService(Forge, ops)), stops.isStopped);
						const context = yield* Effect.context<RuntimeContext>();
						const run: RunPromise = gatedRun((effect) => Effect.runPromiseWith(context)(effect), stops.isStopped);
						const steps = runtime.steward.withForge(forge).session;
						const outcome = yield* Effect.tryPromise({
							try: () => runPhase({ instance, id: session, state, phase, steps, runtime, sessions, agents, run, attempt }),
							catch: (error) => error,
						}).pipe(Effect.catch((error) => (error instanceof TransientStepError ? Effect.fail(error) : Effect.die(error))));
						yield* Effect.orDie(sessions.send(recordStep(session, number, step, outcome, runtime.now()), { commandId: `${key}/record` }));
					}),
				).pipe(Effect.provideService(HostStops, stops)),
			}),
		);
});

type Runtime = Effect.Success<ReturnType<Context.Service.Shape<typeof InstanceRuntimes>["of"]>>;

/** Run the step `phase` of a session with the step code of the Steward engine. */
async function runPhase(options: {
	readonly instance: InstanceId;
	readonly id: string;
	readonly state: StewardSessionState;
	readonly phase: StewardPhase;
	readonly steps: StewardSteps;
	readonly runtime: Runtime;
	readonly sessions: Sessions;
	readonly agents: Context.Service.Shape<typeof StewardAgents>;
	readonly run: RunPromise;
	readonly attempt: StepAttempt;
}): Promise<StepOutcome> {
	const { state, runtime, steps } = options;
	const context = stepRun(options);
	const input = state.input as StewardInput;
	const step = (phase: StewardPhase, work: Work) => runStewardStep(steps, input, work, phase, context, runtime, options.attempt);
	let outcome = await step(options.phase, state.work);
	// The first step of a session starts it, then looks at once.
	if (options.phase === "start" && "next" in outcome && outcome.next === "look") outcome = await step("look", outcome.work);
	// A person who ends the session (a stop Command or a removed label) stops it: the Run list says so.
	if (options.phase === "end" && "end" in outcome && outcome.end === "done" && (state.work.end?.reason === "command" || state.work.end?.reason === "label")) {
		return { end: "stopped" };
	}
	return outcome;
}

/**
 * Run one attempt of a step of a session. A transient error before the last attempt fails with `TransientStepError`,
 * and `retryStep` runs the step again. On the last attempt, `fail` completes what the session owns on the Forge, and
 * the session ends as failed. Without access to the Forge, the session ends, and the next request starts a new one. A
 * limit that can lift later (a monthly Spend limit, a 402) pauses the session; any other stop ends it. After a stop of
 * the host, the step ends with `HostStoppedError` and writes nothing.
 */
export async function runStewardStep(
	steps: StewardSteps,
	input: StewardInput,
	work: Work,
	phase: StewardPhase,
	run: StewardRun,
	host: { readonly log: (message: string, error?: unknown) => void; readonly models: InstanceModels; readonly spend: { readonly guard: SpendGuard }; readonly mySignInUrl: string },
	attempt: StepAttempt,
): Promise<StepOutcome> {
	const { log } = host;
	const state = work as Types.DeepMutable<Work>;
	const outcomeOf = (result: StewardStepResult): StepOutcome => {
		if ("done" in result) return { end: "done" };
		const next = result.next;
		if (next !== "look" && next !== "fix" && next !== "update" && next !== "wait" && next !== "end") throw new Error(`The Steward has no step ${next}`);
		return { next, work: result.state };
	};
	const stopRun = async (stop: RunStop): Promise<StepOutcome> => {
		// `stop` and `pause` write to the Forge: an error there fails the session, as a failed step does.
		try {
			if (stop.pausable) return outcomeOf(await steps.pause(input, state, run, stop));
			await steps.stop(input, state, run, stop);
		} catch (error) {
			if (error instanceof HostStoppedError) throw error;
			log(`Run ${run.runName}: the stop at the step ${phase} failed`, error);
			return { end: "failed" };
		}
		return { end: "stopped" };
	};
	// A session that nothing pays for does only its first step, then ends.
	if (phase !== "start" && run.paidBy.type === "none") return stopRun(notPaidStop(run.paidBy, host.mySignInUrl));
	// The Spend limits count only what the Instance pays: they apply when a model call can go to the Instance Credential.
	const limited = !steps.free.includes(phase) && host.models.instanceMayPay(run.paidBy, steps.roles);
	try {
		// The Spend check can read the Repo config. When the Forge fails, the check fails as the step does.
		const limit = limited ? await host.spend.guard.check(steps.account(input)) : undefined;
		if (limit) return stopRun(spendStop(limit));
		return outcomeOf(await steps.steps[phase](input, state, run));
	} catch (error) {
		if (error instanceof HostStoppedError) throw error;
		// A Spend limit, a 402 or a rejected Personal sign-in stops the session: the step does not run again.
		if (error instanceof RunStopError) return stopRun(error.runStop(host.mySignInUrl));
		if (error instanceof ForgeAccessError) {
			log(`${error.message}. The Run stopped; the next event starts it again.`);
			return { end: "failed" };
		}
		if (!attempt.last && isTransientError(error)) {
			log(`Run ${run.runName}: the step ${phase} failed, and runs again`, error);
			throw new TransientStepError({ message: errorText(error) });
		}
		log(`Run ${run.runName}: the step ${phase} failed`, error);
		try {
			await steps.fail(input, state, run, error);
		} catch (failure) {
			if (failure instanceof HostStoppedError) throw failure;
			log(`Run ${run.runName}: the fail handler of the Steward failed`, failure);
		}
		return { end: "failed" };
	}
}

/** A step as the Steward engine sees it: its round runs as a session of the Steward process, and the aggregate keeps the round. */
function stepRun(options: {
	readonly instance: InstanceId;
	readonly id: string;
	readonly state: StewardSessionState;
	readonly runtime: Runtime;
	readonly sessions: Sessions;
	readonly agents: Context.Service.Shape<typeof StewardAgents>;
	readonly run: RunPromise;
}): StewardRun {
	const { instance, id, state, runtime, sessions, agents, run } = options;
	const runName = state.run;
	const paidBy = state.paidBy as PaidBy;
	const errors = new Map<string, string | undefined>();
	return {
		runName,
		paidBy,
		async agent(key, request) {
			if (!request.workspace) throw new Error("A Steward step runs only agents with a working folder");
			const { sandboxId, environment, scope } = request.workspace;
			const round: RoundAs = { instance, sandboxId, environment, scope, scopeKey: `${runName}/${key}/scope` };
			// The Model role, the instructions and the turn limit reach the model of the session through the aggregate,
			// and the tools of the session find their round there, also after a restart.
			await run(
				sessions.send(
					new RecordStewardRound({
						session: id,
						number: state.session,
						round: {
							key,
							role: request.role,
							instructions: request.instructions,
							...(request.maxTurns !== undefined && { maxTurns: request.maxTurns }),
							sandboxId,
							environment: environment as never,
							scope: scope as unknown as RoundScope,
						},
					}),
				),
			);
			const answer = await run(agents.run(instance, runName, key, { prompt: request.prompt, round }));
			if (answer.value === undefined) {
				const now = await run(sessions.get(id));
				const stop = now.stops.find((s) => s.key === key)?.stop as AgentStop | undefined;
				errors.set(key, stop?.reason === "model-error" ? stop.error : undefined);
				await stopOnAnswer(paidBy, runtime.models, { refused: now.refused.includes(key), stop });
			}
			return answer.value as never;
		},
		releaseWorkspace: (sandboxId) => agents.release(sandboxId),
		now: runtime.now,
		agentError: async (key) => errors.get(key),
	};
}

/** The policy and the sagas of the Steward sessions, for the Domain model of the Instance program. */
export const stewardWorkLive = Layer.mergeAll(
	StewardWorkLive,
	StewardLook.toLayer(stepHandler),
	StewardRound.toLayer(stepHandler),
	StewardUpdate.toLayer(stepHandler),
	StewardEnd.toLayer(stepHandler),
);

/** The id of the Steward session of a pull request. */
function idOf(instance: InstanceId, pr: PullRequestRef): string {
	return stewardSessionId(instance, repoFullName(pr.repo), pr.number);
}

/** The `StewardSessions` port of the Steward engine of one Instance, on the StewardSession aggregate. */
export function stewardSessionsPort(options: {
	readonly instance: InstanceId;
	readonly models: InstanceModels;
	readonly roles: ReadonlySet<ModelRoleName>;
	readonly sessions: Sessions;
	readonly runList: Context.Service.Shape<typeof RunList>;
	readonly run: RunPromise;
	readonly now: () => number;
}): StewardSessions {
	const { instance, models, sessions, run } = options;
	const role = mappedRole(options.roles, "steward");
	const read = (pr: PullRequestRef) => run(sessions.get(idOf(instance, pr)));
	const port: StewardSessions = {
		async start({ pr, requestId, input, payer, onPush, spendStopped }) {
			const id = idOf(instance, pr);
			const state = await run(sessions.get(id));
			if (activeSession(state.status)) {
				await port.signal(pr, requestId, { type: "look" });
				return "run-active";
			}
			if (onPush && state.pushStart !== null) return "refused";
			// The Payer is decided before the start and kept in the session, so a replay does not change it.
			const paidBy = await models.paidBy(payer, [role]);
			if (spendStopped && models.instanceMayPay(paidBy, [role]) && (await spendStopped())) return "spend-stopped";
			const start = new StartStewardSession({
				session: id,
				base: stewardRunName(pr.repo, pr.number),
				input,
				paidBy: paidBy as never,
				onPush: Boolean(onPush),
				at: options.now(),
			});
			const result = await run(
				sessions.send(start, { commandId: `steward-start/${requestId}` }).pipe(
					Effect.as("started" as const),
					Effect.catchTags({
						StewardSessionActive: () => Effect.succeed("run-active" as const),
						StewardPushStartUsed: () => Effect.succeed("refused" as const),
					}),
				),
			);
			if (result === "run-active") await port.signal(pr, requestId, { type: "look" });
			return result;
		},
		async signal(pr, requestId, event) {
			const id = idOf(instance, pr);
			const active = activeSession((await run(sessions.get(id))).status);
			return run(
				sessions.send(receiveEvent(id, event), { commandId: `steward-event/${requestId}` }).pipe(
					Effect.as(active ? ("delivered" as const) : ("no-run" as const)),
					Effect.catchTag("NoStewardSession", () => Effect.succeed("no-run" as const)),
				),
			);
		},
		async onBase(repo, branch) {
			const list = await run(Effect.map(options.runList.get(instance), Option.getOrUndefined));
			const numbers = new Set<number>();
			for (const row of Object.values(list?.runs ?? {})) {
				if (row.kind !== STEWARD_KIND || row.status === "completed" || row.status === "stopped" || row.status === "failed") continue;
				if (row.repo !== repoFullName(repo) || row.pullRequest === undefined) continue;
				numbers.add(row.pullRequest);
			}
			const found: number[] = [];
			for (const number of numbers) {
				const state = await read({ repo, number });
				if (activeSession(state.status) && state.input.baseRef === branch) found.push(number);
			}
			return found.sort((a, b) => a - b);
		},
		async ended(pr, session) {
			const state = await read(pr);
			return state.run !== session || state.stopped || state.status === "Ending" || state.status === "Ended";
		},
		async rerunOf(pr, headSha, check) {
			return (await read(pr)).reruns.find((r) => r.headSha === headSha && r.check === check)?.jobId ?? null;
		},
		async claimRerun(pr, headSha, check, jobId) {
			if ((await port.rerunOf(pr, headSha, check)) !== null) return false;
			await run(sessions.send(new ClaimStewardRerun({ session: idOf(instance, pr), rerun: { headSha, check, jobId } })));
			return (await port.rerunOf(pr, headSha, check)) === jobId;
		},
		async releaseRerun(pr, headSha, check) {
			await run(sessions.send(new ReleaseStewardRerun({ session: idOf(instance, pr), headSha, check })));
		},
		async recordSetupScript(pr, session, entry) {
			const state = await read(pr);
			if (state.run !== session) return;
			await run(sessions.send(new RecordStewardSetupScript({ session: idOf(instance, pr), number: state.session, entry })));
		},
	};
	return port;
}

/** The session state and the agent key of a Steward round session `<Run name>/<agent key>`; `undefined` for another session. */
async function roundOfSession(sessions: Sessions, run: RunPromise, instance: InstanceId, rest: string) {
	const id = pullRequestOf(instance, rest);
	if (id === undefined || !/#\d+\/steward(?:\/\d+)?\//.test(rest)) return undefined;
	const state = await run(sessions.get(id));
	if (state.session === 0 || !rest.startsWith(`${state.run}/`)) return undefined;
	return { id, state, key: rest.slice(state.run.length + 1) };
}

/**
 * What the model of a Steward round session reads of its session: the Payer, the Spend account, what the round asks,
 * and where it reports a stop or a 402. `undefined` for a session that is not a Steward round.
 */
export async function stewardRunModel(sessions: Sessions, run: RunPromise, instance: InstanceId, rest: string) {
	const found = await roundOfSession(sessions, run, instance, rest);
	if (found === undefined) return undefined;
	const { id, state, key } = found;
	const round = state.round?.key === key ? state.round : undefined;
	const { owner, repo, number, baseRef } = state.input;
	return {
		name: state.run,
		paidBy: state.paidBy as PaidBy,
		account: { agent: "steward" as const, repo: `${owner}/${repo}`, pullRequest: number, baseRef },
		asked: round ? { role: round.role, instructions: round.instructions, ...(round.maxTurns !== undefined && { maxTurns: round.maxTurns }) } : {},
		refusePayment: () => run(sessions.send(new RefuseStewardRoundPayment({ session: id, key }))).then(() => undefined),
		stop: (stop: AgentStop) => run(sessions.send(new StopStewardRoundAgent({ session: id, key, stop }))).then(() => undefined),
	};
}

/** The round of a Steward round session, as its tools read it; `undefined` when the session keeps no round for it. */
export async function stewardRoundOf(sessions: Sessions, run: RunPromise, sessionKey: string): Promise<RoundAs | undefined> {
	const instance = instanceOfKey(sessionKey);
	if (instance === undefined) return undefined;
	const rest = sessionKey.slice(instance.length + 1);
	const found = await roundOfSession(sessions, run, instance, rest);
	const round = found?.state.round;
	if (found === undefined || round?.key !== found.key) return undefined;
	return { instance, sandboxId: round.sandboxId, environment: round.environment as unknown as Json, scopeKey: `${rest}/scope`, scope: round.scope as unknown as Json };
}

/** The scope of the host tools of `round` as the session keeps it now, and how a tool updates it. */
export async function stewardToolScope(sessions: Sessions, run: RunPromise, round: RoundAs) {
	const rest = round.scopeKey.endsWith("/scope") ? round.scopeKey.slice(0, -"/scope".length) : round.scopeKey;
	const found = await roundOfSession(sessions, run, round.instance, rest);
	const kept = found?.state.round?.key === found?.key ? found?.state.round?.scope : undefined;
	return {
		scope: (kept ?? round.scope) as unknown as Json,
		update: async (next: Json) => {
			if (found === undefined) return;
			await run(sessions.send(new UpdateStewardRoundScope({ session: found.id, key: found.key, scope: next as unknown as RoundScope })));
		},
	};
}

/** The setup scripts of the rounds of the Steward session `runName`, for the Run page; none for a session that is not the last one. */
export async function stewardSetupScripts(sessions: Sessions, run: RunPromise, instance: InstanceId, runName: string): Promise<readonly SetupScriptRun[]> {
	const id = pullRequestOf(instance, runName);
	if (id === undefined) return [];
	const state = await run(sessions.get(id));
	return state.run === runName ? (state.setupScripts as readonly SetupScriptRun[]) : [];
}

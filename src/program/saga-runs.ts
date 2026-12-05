// What the sagas of the Instance program share: how a stop of the host cuts off an activity in flight, the retries of a
// step after a transient error, and the `runAgent` activity that runs one agent session to its output tool call.
//
// A stop on Rivet kills the node: an activity in flight keeps no result, and the next node runs it again. The in-memory
// host of the tests does not stop saga runs when its scope closes, so the harness gives `HostStops`: a stop then suspends
// the activities in flight, and the next boot resumes their runs (`test/harness/program-hosts.ts`).
import type * as AI from "@alchemy.run/ai";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { Activity, type Workflow, WorkflowEngine } from "effect/workflow";
import { AgentStop } from "./agent-stop.ts";
import { outputOf } from "./review-agents.ts";

/** A saga run that a stop cut off: the workflow (as the engine registered it) and the execution. */
export interface CutRun {
	readonly workflow: Workflow.Any;
	readonly executionId: string;
}

/**
 * What a stop of the host does to an activity in flight. `stopped` ends when the host stops, and `isStopped` says
 * whether it did. `cut` hears of each run whose activity the stop suspended, so the next boot can resume it.
 */
export class HostStops extends Context.Service<
	HostStops,
	{ readonly stopped: Effect.Effect<void>; readonly isStopped: () => boolean; readonly cut: (run: CutRun) => void }
>()("open-ship/HostStops") {}

/** A host whose stop ends the process, as a node of Rivet: an activity in flight never sees the stop. */
export const NeverStops = Layer.succeed(HostStops, { stopped: Effect.never, isStopped: () => false, cut: () => {} });

/** The host stopped, so the work of its boot makes no more calls (see `stopGate`). */
export class HostStoppedError extends Error {
	override readonly name = "HostStoppedError";
	constructor() {
		super("The host stopped: this boot makes no more calls");
	}
}

/**
 * `target` with a gate on each method: after the host stops, a call fails with `HostStoppedError` and does not run.
 * A stop interrupts an activity, but not the Promise code in it. With the gate, that code makes no Forge call, git
 * command or Domain command beside the run that the next boot resumes. Each method of `target` must return a Promise.
 */
export function stopGate<T extends object>(target: T, isStopped: () => boolean): T {
	return new Proxy(target, {
		get(object, property, receiver) {
			const value: unknown = Reflect.get(object, property, receiver);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => (isStopped() ? Promise.reject(new HostStoppedError()) : value.apply(object, args));
		},
	});
}

/** `run` with the gate of `stopGate`: after the host stops, it runs no Effect. */
export function gatedRun<R>(run: <A>(effect: Effect.Effect<A, unknown, R>) => Promise<A>, isStopped: () => boolean) {
	return <A>(effect: Effect.Effect<A, unknown, R>): Promise<A> => (isStopped() ? Promise.reject(new HostStoppedError()) : run(effect));
}

/** How many times a step of a Run runs before its transient error fails the Run. */
export const STEP_ATTEMPTS = 3;

/** The waits before the second and the third attempt of a step: 1 s, then 5 s. */
export const STEP_RETRY_SCHEDULE = Schedule.exponential("1 second", 5);

/** An attempt of a step failed with a transient error (a 5xx, a 429 or a network failure). `retryStep` runs it again. */
export class TransientStepError extends Schema.TaggedError<TransientStepError>()("TransientStepError", { message: Schema.String }) {}

/** One attempt of a step: its number, from 1, and whether it is the last one. The last attempt fails the step itself. */
export interface StepAttempt {
	readonly number: number;
	readonly last: boolean;
}

/**
 * Run a step of a saga with its attempts. `attempt` makes the activity of one attempt. An attempt that fails with
 * `TransientStepError` runs again, up to `STEP_ATTEMPTS` times in all. The waits come from `Activity.retry` on the
 * Effect clock: a durable clock on Rivet, and the clock of the test in the test harness. The last attempt must not
 * fail with `TransientStepError`: it runs the fail branch of its Run.
 */
export const retryStep = <A, E, R>(name: string, attempt: (attempt: StepAttempt) => Effect.Effect<A, E | TransientStepError, R>) =>
	Activity.retry(
		Effect.flatMap(Activity.CurrentAttempt, (number) => attempt({ number, last: number >= STEP_ATTEMPTS })),
		{ name: `${name}/retry`, schedule: STEP_RETRY_SCHEDULE, times: STEP_ATTEMPTS - 1, while: (error) => error instanceof TransientStepError },
	).pipe(
		// The last attempt gives no `TransientStepError`: one that comes through is a defect of the step.
		Effect.catch((error) => (error instanceof TransientStepError ? Effect.die(error) : Effect.fail(error as Exclude<E, TransientStepError>))),
	);

/**
 * Run the body of an activity until the host stops. A stop suspends the activity as `Workflow.suspend` does: the run
 * keeps no result for it, lets go of its lock, and runs the activity again when a boot resumes the run. A bare interrupt
 * does not do this: `Activity.make` runs an interrupted body again, up to 10 times, and then the run dies.
 */
export const untilStopped = <A, E, R>(body: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const stops = yield* HostStops;
		const instance = yield* WorkflowEngine.WorkflowInstance;
		return yield* Effect.raceFirst(
			body,
			Effect.andThen(
				stops.stopped,
				Effect.suspend(() => {
					instance.suspended = true;
					stops.cut({ workflow: instance.workflow, executionId: instance.executionId });
					return Effect.interrupt;
				}),
			),
		);
	});

/** An agent session stopped with no output: the saga runs its stop branch. `stop` says why. */
export class RunStopped extends Schema.TaggedError<RunStopped>()("RunStopped", { stop: AgentStop }) {}

/**
 * The activity that runs one agent session: start it, prompt it with `requestId: "start"` (a session that answered
 * before gives the answer it stored), and give the input of its last `output` tool call. A session that ended with no
 * output and told its Run why (`AgentStopped`) fails the activity with `RunStopped`; one that told nothing gives
 * `undefined`. A stop of the host suspends the activity, and a boot runs it again.
 */
export const runAgent = <S extends Schema.Top>(options: {
	/** The name of the activity, unique in its saga, such as `lens/security`. */
	readonly name: string;
	/** Start the session, as `client.start(key, { as })` does. Starting a session that started does nothing. */
	readonly start: Effect.Effect<void, unknown, RuntimeContext>;
	readonly session: Pick<AI.Session, "prompt" | "history">;
	readonly prompt: string;
	/** The name of the output tool. */
	readonly output: string;
	/** The schema of the input of the output tool call, which the saga journals. */
	readonly success: S;
	/** The stop that the session told its Run with `AgentStopped`, read from the Run; `undefined` when it told none. */
	readonly stopOf: Effect.Effect<AgentStop | undefined, unknown, RuntimeContext>;
}) => {
	const success = Schema.UndefinedOr(options.success);
	type Needs = HostStops | RuntimeContext | WorkflowEngine.WorkflowInstance;
	const execute: Effect.Effect<Schema.UndefinedOr<S>["Type"], RunStopped, Needs> = untilStopped(
		Effect.gen(function* () {
			yield* Effect.orDie(options.start);
			yield* Effect.orDie(options.session.prompt(options.prompt, { requestId: "start" }));
			const value = yield* Effect.orDie(outputOf(options.session, options.output));
			if (value !== undefined) return value as S["Type"];
			const stop = yield* Effect.orDie(options.stopOf);
			if (stop !== undefined) return yield* new RunStopped({ stop });
			return undefined;
		}),
	);
	return Activity.make<Needs, Schema.UndefinedOr<S>, typeof RunStopped>({ name: options.name, success, error: RunStopped, execute });
};

// What the sagas of the Instance program share: how a stop of the host cuts off an activity in flight, and the
// `runAgent` activity that runs one agent session to its output tool call.
//
// A stop on Rivet kills the node: an activity in flight keeps no result, and the next node runs it again. The in-memory
// host of the tests does not stop saga runs when its scope closes, so the harness gives `HostStops`: a stop then suspends
// the activities in flight, and the next boot resumes their runs (`test/harness/program-hosts.ts`).
import type * as AI from "@alchemy.run/ai";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
 * What a stop of the host does to an activity in flight. `stopped` ends when the host stops; `cut` hears of each run
 * whose activity the stop suspended, so the next boot can resume it.
 */
export class HostStops extends Context.Service<HostStops, { readonly stopped: Effect.Effect<void>; readonly cut: (run: CutRun) => void }>()(
	"open-ship/HostStops",
) {}

/** A host whose stop ends the process, as a node of Rivet: an activity in flight never sees the stop. */
export const NeverStops = Layer.succeed(HostStops, { stopped: Effect.never, cut: () => {} });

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

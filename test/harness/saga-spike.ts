// The model of the saga spike (ticket 19): a saga with three activities, one Forge write to a fake, one AI session
// `prompt` and one command, then two waits: a `DurableDeferred` that a caller signals, and one that a policy signals when
// a scheduled command arrives. The test hosts it on the local Rivet pool (saga-spike-rivet.ts) and in memory, and stops
// the host in the middle. The fake Forge and the fake model are HTTP routes of the test process at SPIKE_URL
// (see spike-outside.ts).
import * as AI from "@alchemy.run/ai";
import * as Domain from "@alchemy.run/domain";
import * as Pi from "@alchemy.run/pi";
import { LanguageModel } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Activity, DurableDeferred, WorkflowEngine } from "effect/workflow";

/** The URL of the fake Forge and the fake model, read when a call is made. */
const outside = (path: string) => {
	const base = globalThis.process.env.SPIKE_URL;
	if (base === undefined) throw new Error("SPIKE_URL is not set");
	return new URL(path, base).href;
};

const post = (path: string, body: unknown) =>
	Effect.tryPromise(async () => {
		const response = await fetch(outside(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		if (!response.ok) throw new Error(`${path} answered ${response.status}`);
		return (await response.json()) as Record<string, unknown>;
	}).pipe(Effect.orDie);

/** The outbound Forge, with the one op that the spike calls. */
export class SpikeForge extends Domain.ExternalSystem("SpikeForge", {
	postComment: { args: { run: Schema.String, body: Schema.String }, success: { id: Schema.Number } },
}) {}

/** The Forge adapter: each call is one write to the fake Forge. */
export const SpikeForgeLive = SpikeForge.toLayer(
	Effect.succeed({ postComment: ({ run, body }) => Effect.map(post("/forge/comments", { run, body }), (r) => ({ id: Number(r.id) })) }),
);

export class AnswerRecorded extends Domain.Event("AnswerRecorded", { answer: Schema.String }) {}
export class Pinged extends Domain.Event("Pinged", {}) {}

export class RecordAnswer extends Domain.Command("RecordAnswer", {
	input: { job: Schema.String, answer: Schema.String },
	events: [AnswerRecorded],
}) {}
export class Ping extends Domain.Command("Ping", { input: { job: Schema.String }, events: [Pinged] }) {}

/** What a saga run reported: how many answers and pings arrived. Each must arrive once. */
export class SpikeJob extends Domain.Aggregate("SpikeJob", {
	id: Schema.String,
	state: Schema.Struct({ answers: Schema.Int, pings: Schema.Int }),
	initial: { answers: 0, pings: 0 },
	commands: [RecordAnswer, Ping],
	keyOf: (command) => command.job,
	decide: {
		RecordAnswer: (_state, { answer }) => [new AnswerRecorded({ answer })],
		Ping: () => [new Pinged({})],
	},
	evolve: {
		AnswerRecorded: (state) => ({ ...state, answers: state.answers + 1 }),
		Pinged: (state) => ({ ...state, pings: state.pings + 1 }),
	},
}) {}

/** The model that answers the session: each call is one request to the fake model. */
export class SpikeModel extends AI.Model<SpikeModel>()("spike") {}

const textParts = (text: string) => [
	{ type: "text-start", id: "0" },
	{ type: "text-delta", id: "0", delta: text },
	{ type: "text-end", id: "0" },
	{ type: "finish", reason: "stop", usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } } },
];

const SpikeLanguageModel = Layer.effect(
	LanguageModel.LanguageModel,
	Effect.gen(function* () {
		const call = () => Effect.map(post("/model", {}), (r) => textParts(String(r.text)));
		return yield* LanguageModel.make({
			generateText: () => call() as never,
			streamText: () => Stream.unwrap(Effect.map(call(), (parts) => Stream.fromIterable(parts))) as never,
		});
	}),
);

/** The AI process of the spike: one session per saga run. */
export class SpikeAgent extends AI.Process<SpikeAgent>()("SpikeAgent", {}) {}

/** The session process on the Pi harness, with its conversations in `storage`. */
export const spikeAgent = (storage: Layer.Layer<Pi.Storage>) =>
	SpikeAgent.toLayer({ description: "Answer one question." })`Answer the question in one word.`.pipe(
		Layer.provide(
			Layer.mergeAll(Pi.HarnessLive, AI.DefaultModel(SpikeModel)).pipe(
				Layer.provideMerge(Layer.mergeAll(storage, SpikeModel.layer(SpikeLanguageModel))),
			),
		),
	);

/**
 * What a stop of the host does to an activity in flight. On Rivet a stop kills the node, so nothing is needed. The
 * in-memory host does not stop saga runs when its scope closes: `stopped` ends when the harness stops the host.
 */
export class HostStops extends Context.Service<HostStops, { readonly stopped: Effect.Effect<void> }>()("spike/HostStops") {}

export const NeverStops = Layer.succeed(HostStops, { stopped: Effect.never });

/**
 * Run the body of an activity until the host stops. A stop suspends the activity as `Workflow.suspend` does: the run
 * keeps no result for it, lets go of its lock, and runs the activity again when a boot resumes the run. A bare
 * interrupt does not do this: `Activity.make` runs an interrupted body again, up to 10 times, and then the run dies.
 */
export const untilStopped = <A, E, R>(body: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const { stopped } = yield* HostStops;
		const instance = yield* WorkflowEngine.WorkflowInstance;
		return yield* Effect.raceFirst(
			body,
			Effect.andThen(
				stopped,
				Effect.suspend(() => {
					instance.suspended = true;
					return Effect.interrupt;
				}),
			),
		);
	});

/** The caller signals it. */
export const Go = DurableDeferred.make("go", { success: Schema.String });
/** The policy `SpikeWake` signals it when the scheduled `Ping` arrives. */
export const PingArrived = DurableDeferred.make("ping-arrived", { success: Schema.Int });

/** How long after the `arm` activity the scheduled `Ping` arrives. */
export const PING_AFTER_MS = 20_000;

export class SpikeRun extends Domain.Saga("SpikeRun", {
	key: Schema.String,
	input: { wait: Schema.Boolean },
	result: { text: Schema.String },
}) {}

export const SpikeRunLive = SpikeRun.toLayer(
	Effect.gen(function* () {
		const forge = yield* SpikeForge;
		const agent = yield* SpikeAgent;
		const jobs = yield* SpikeJob;
		return Effect.fn(function* ({ key, wait }) {
			yield* Activity.make({
				name: "comment",
				success: Schema.Number,
				execute: Effect.map(forge.postComment({ run: key, body: "The run started." }), (r) => r.id),
			});
			const answer = yield* Activity.make({
				name: "ask",
				success: Schema.String,
				execute: untilStopped(
					Effect.gen(function* () {
						yield* agent.start(key);
						// The same request ID after a restart: a session that answered gives the answer it stored.
						const reply = yield* agent.get(key).prompt("What is the answer?", { requestId: "start" });
						return reply.text;
					}).pipe(Effect.orDie),
				),
			});
			yield* Activity.make({
				name: "record",
				execute: jobs.send(new RecordAnswer({ job: key, answer }), { commandId: `${key}/record` }).pipe(Effect.asVoid, Effect.orDie),
			});
			if (!wait) return { text: answer };
			yield* Activity.make({
				name: "arm",
				execute: jobs.schedule(new Ping({ job: key }), { after: PING_AFTER_MS, commandId: `${key}/ping` }).pipe(Effect.asVoid, Effect.orDie),
			});
			const go = yield* DurableDeferred.await(Go);
			const pings = yield* DurableDeferred.await(PingArrived);
			return { text: `${answer}/${go}/${pings}` };
		});
	}),
);

/** When the scheduled `Ping` arrives, signal the saga run of the job. */
export class SpikeWake extends Domain.Policy("SpikeWake", { from: SpikeJob, on: [Pinged] }) {}

export const SpikeWakeLive = SpikeWake.toLayer(
	Effect.gen(function* () {
		const runs = yield* SpikeRun;
		const jobs = yield* SpikeJob;
		return ({ source }) =>
			Effect.gen(function* () {
				const { pings } = yield* jobs.get(source.id);
				yield* runs.get(source.id).signal(PingArrived, pings);
			}).pipe(Effect.orDie);
	}),
);

export class SagaSpike extends Domain.Model("SagaSpike", {
	aggregates: [SpikeJob],
	policies: [SpikeWake],
	sagas: [SpikeRun],
}) {}

/**
 * The spike program on a Domain platform and an object host (both in `platform`), with the session conversations in
 * `storage` and the stops of `stops`.
 */
export function spikeProgram<E, R>(platform: Layer.Layer<any, E, R>, storage: Layer.Layer<Pi.Storage>, stops: Layer.Layer<HostStops> = NeverStops) {
	const sessions = AI.layerObjects(spikeAgent(storage));
	return SagaSpike.layer(Layer.mergeAll(SpikeRunLive, SpikeWakeLive)).pipe(
		Layer.provide(Layer.mergeAll(sessions, SpikeForgeLive, stops)),
		Layer.provide(platform),
	);
}

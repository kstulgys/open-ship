// The hosts of the Instance test harness, which later tests of the Instance program stand on: the object host (one
// object per session, and no object outside an Instance), and the stop and boot of a saga run with an agent activity.
import * as AI from "@alchemy.run/ai";
import * as Domain from "@alchemy.run/domain";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import { Activity } from "effect/workflow";
import { describe, expect, it } from "vitest";
import type { AgentStop } from "../src/program/agent-stop.ts";
import { runAgent } from "../src/program/saga-runs.ts";
import { inMemoryObjectHost, KeptState, resumeSagas } from "./harness/program-hosts.ts";

class Echo extends AI.Process<Echo>()("Echo", {}) {}

describe("The in-memory object host of the test harness", () => {
	it("hosts each session in an object of its own, and refuses a key that does not start with an Instance id", async () => {
		let builds = 0;
		const played = AI.scripted(
			Echo,
			Effect.sync(() => {
				builds++;
				return ({ key, text }: AI.Turn) => Effect.succeed(`${key}: ${text}`);
			}),
		);
		const sessions = AI.layerObjects(played).pipe(Layer.provide(inMemoryObjectHost(new Set(["acme"]))));

		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const echo = yield* Echo;
				const reply = yield* echo.get("acme/pr-1").prompt("first");
				yield* echo.get("acme/pr-1").prompt("second");
				yield* echo.get("acme/pr-2").prompt("third");
				const outside = yield* Effect.exit(echo.get("pr-3").prompt("fourth"));
				return {
					reply: reply.text,
					first: (yield* echo.get("acme/pr-1").history({ take: 10 })).items.length,
					second: (yield* echo.get("acme/pr-2").history({ take: 10 })).items.length,
					outside,
				};
			}).pipe(Effect.provide(sessions), Effect.provide(RuntimeContext.phantom), Effect.scoped) as Effect.Effect<{
				reply: string;
				first: number;
				second: number;
				outside: Exit.Exit<unknown, unknown>;
			}>,
		);

		expect(result).toMatchObject({ reply: "acme/pr-1: first", first: 4, second: 2 });
		// One build where the host is, then one in the object of each session.
		expect(builds).toBe(3);
		expect(Exit.isFailure(result.outside)).toBe(true);
		expect(String(Exit.isFailure(result.outside) && result.outside.cause)).toContain("does not start with the id of an Instance");
	});
});

class Answered extends Domain.Event("Answered", { answer: Schema.String }) {}
class RecordAnswer extends Domain.Command("RecordAnswer", { input: { job: Schema.String, answer: Schema.String }, events: [Answered] }) {}

/** What each saga run recorded: each answer must arrive once. */
class Job extends Domain.Aggregate("Job", {
	id: Schema.String,
	state: Schema.Struct({ answers: Schema.Array(Schema.String) }),
	initial: { answers: [] },
	commands: [RecordAnswer],
	keyOf: (command) => command.job,
	decide: { RecordAnswer: (_state, { answer }) => [new Answered({ answer })] },
	evolve: { Answered: (state, event) => ({ answers: [...state.answers, event.answer] }) },
}) {}

class AskAgent extends Domain.Saga("AskAgent", { key: Schema.String, input: { stops: Schema.Boolean }, result: { text: Schema.String } }) {}

/**
 * A fake agent session that outlives the boots of the program, as a session object does. Its first prompt waits until
 * `answer` is called; each later prompt answers at once. With `output`, the answer is a call of the output tool
 * `submit_verdict`; without it, the session ends with no output.
 */
class FakeSession {
	readonly output: boolean;
	constructor(output = true) {
		this.output = output;
	}
	prompts = 0;
	readonly reached = Deferred.makeUnsafe<void>();
	readonly #first = Deferred.makeUnsafe<void>();
	answer(): void {
		Deferred.doneUnsafe(this.#first, Effect.void);
	}
	readonly session = {
		prompt: () => {
			const fake = this;
			return Effect.gen(function* () {
				fake.prompts++;
				Deferred.doneUnsafe(fake.reached, Effect.void);
				if (fake.prompts === 1) yield* Deferred.await(fake.#first);
				return { text: "" };
			});
		},
		history: () => {
			const toolCalls = this.output ? [{ id: "1", name: "submit_verdict", input: { verdict: "real" } }] : [];
			return Effect.succeed({ items: this.prompts === 0 ? [] : [{ seq: 1, item: { type: "assistant", text: "Stopped.", toolCalls } }], next: undefined });
		},
	} as unknown as Pick<AI.Session, "prompt" | "history">;
}

/** The test program: one saga with the `runAgent` activity, then a command. A run with `stops` has an agent that stopped. */
function program(kept: KeptState, fake: FakeSession) {
	const live = AskAgent.toLayer(
		Effect.gen(function* () {
			const jobs = yield* Job;
			return Effect.fn(function* ({ key, stops }) {
				const stop: AgentStop = { reason: "spend", stop: { message: "The monthly Spend limit is reached." } };
				const text = yield* runAgent({
					name: "ask",
					start: Effect.void,
					session: fake.session,
					prompt: "Is the Finding real?",
					output: "submit_verdict",
					success: Schema.Struct({ verdict: Schema.String }),
					stopOf: Effect.succeed(stops ? stop : undefined),
				}).pipe(
					Effect.map((answer) => answer?.verdict ?? "none"),
					Effect.catchTag("RunStopped", (error) => Effect.succeed(`stopped: ${error.stop.reason}`)),
				);
				yield* Activity.make({
					name: "record",
					execute: jobs.send(new RecordAnswer({ job: key, answer: text }), { commandId: `${key}/record` }).pipe(Effect.asVoid, Effect.orDie),
				});
				return { text };
			});
		}),
	);
	class Asking extends Domain.Model("Asking", { aggregates: [Job], sagas: [AskAgent] }) {}
	return Asking.layer(live).pipe(Layer.provide(Layer.mergeAll(kept.sagas.boot(), RuntimeContext.phantom)), Layer.provideMerge(kept.domain.layer));
}

/** One boot of the test program on `kept`. `stop` stops the host as the Instance harness does, then ends the boot. */
function boot(kept: KeptState, fake: FakeSession) {
	const runtime = ManagedRuntime.make(program(kept, fake) as Layer.Layer<any>);
	return {
		run: <A, E>(effect: Effect.Effect<A, E, any>) => runtime.runPromise(effect as Effect.Effect<A, E, never>),
		async stop() {
			kept.sagas.stop();
			await runtime.dispose();
		},
	};
}

describe("A saga run on the in-memory hosts of the test harness", () => {
	it("cuts off the agent activity at a stop, and completes the run once after the next boot resumes it", async () => {
		const kept = new KeptState(Date.now);
		const fake = new FakeSession();
		const first = boot(kept, fake);
		await first.run(Effect.flatMap(AskAgent, (runs) => runs.start("acme/job-1", { stops: false })));
		await Effect.runPromise(Deferred.await(fake.reached));
		await first.stop();
		expect(kept.sagas.cut).toHaveLength(1);

		const second = boot(kept, fake);
		const result = await second.run(
			Effect.gen(function* () {
				yield* resumeSagas(kept);
				return yield* (yield* AskAgent).get("acme/job-1").result.pipe(Effect.timeout("20 seconds"));
			}),
		);
		const job = await second.run(Effect.flatMap(Job, (jobs) => jobs.get("acme/job-1")));
		await second.stop();
		fake.answer();

		expect(result).toEqual({ text: "real" });
		expect(job.answers).toEqual(["real"]);
		// The cut-off prompt is made again after the boot; the session answers it once.
		expect(fake.prompts).toBe(2);
		expect(kept.sagas.cut).toHaveLength(0);
	});

	it("fails the agent activity with RunStopped when the session told its Run why it stopped", async () => {
		const kept = new KeptState(Date.now);
		const fake = new FakeSession(false);
		fake.answer();
		const host = boot(kept, fake);
		const result = await host.run(
			Effect.gen(function* () {
				const runs = yield* AskAgent;
				yield* runs.start("acme/job-2", { stops: true });
				return yield* runs.get("acme/job-2").result.pipe(Effect.timeout("20 seconds"));
			}),
		);
		const job = await host.run(Effect.flatMap(Job, (jobs) => jobs.get("acme/job-2")));
		await host.stop();
		expect(result.text).toBe("stopped: spend");
		expect(job.answers).toEqual(["stopped: spend"]);
	});
});

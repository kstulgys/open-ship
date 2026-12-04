// Sagas on the local Rivet host, a spike for ticket 17 (ticket 19). The spike model (harness/saga-spike.ts) runs a saga
// with a Forge write, an AI session prompt and a command, and waits for a signal and a scheduled command. The tests stop
// the host in the middle of the saga, on Rivet with SIGKILL and in memory as the test harness can emulate it, and check
// that the saga completes once.
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Saga from "@alchemy.run/domain/Saga";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { WorkflowEngine } from "effect/workflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inMemoryObjectHost, KeptState } from "./harness/program-hosts.ts";
import { RivetEngine, stopProcess } from "./harness/rivet-engine.ts";
import { HostStops, SpikeJob, SpikeRun, spikeProgram } from "./harness/saga-spike.ts";
import { ANSWER, SpikeOutside } from "./harness/spike-outside.ts";

let outside: SpikeOutside;

beforeAll(async () => {
	outside = new SpikeOutside();
	globalThis.process.env.SPIKE_URL = await outside.start();
});

afterAll(async () => {
	await outside?.close();
});

describe("in memory", () => {
	/** One boot of the spike program on the state in `kept`; `stop` suspends the activity in flight and ends the boot. */
	function boot(kept: KeptState) {
		const stopped = Deferred.makeUnsafe<void>();
		const platform = Layer.mergeAll(kept.domain.layer, inMemoryObjectHost(new Set(["spike"]), kept.objects));
		const runtime = ManagedRuntime.make(spikeProgram(platform, kept.piStorage, Layer.succeed(HostStops, { stopped: Deferred.await(stopped) })));
		return {
			run: <A, E>(effect: Effect.Effect<A, E, any>) => runtime.runPromise(effect as Effect.Effect<A, E, never>),
			stop: async () => {
				Deferred.doneUnsafe(stopped, Effect.void);
				await runtime.dispose();
			},
		};
	}

	it("completes a saga once after a stop that cuts off its session activity, and a boot that resumes it", async () => {
		const kept = new KeptState(Date.now);
		const key = "spike/memory-1";
		const answersBefore = outside.modelAnswers;
		const held = outside.hold();
		const first = boot(kept);
		await first.run(Effect.flatMap(SpikeRun, (runs) => runs.start(key, { wait: false })));
		await held.reached;
		await first.stop();

		const second = boot(kept);
		const result = await second.run(
			Effect.gen(function* () {
				// The harness resumes the runs that the stop cut off.
				const engine = Saga.engineFor(yield* WorkflowEngine.WorkflowEngine, "SagaSpike");
				yield* engine.resume(SpikeRun.workflow, key);
				const runs = yield* SpikeRun;
				return yield* runs.get(key).result.pipe(Effect.timeout("20 seconds"));
			}),
		);
		const job = await second.run(Effect.flatMap(SpikeJob, (jobs) => jobs.get(key)));
		await second.stop();

		expect(result).toEqual({ text: ANSWER });
		expect(outside.commentsOf(key)).toHaveLength(1);
		expect(job.answers).toBe(1);
		// The cut-off model call gets no answer; the session makes it again after the boot.
		expect(outside.modelAnswers - answersBefore).toBe(1);
	});
});

describe("on the local Rivet host", () => {
	let folder: string;
	let engine: RivetEngine;
	let node: ChildProcess | undefined;
	let caller: string;
	let env: Record<string, string | undefined>;

	const startNode = () => engine.startNode(env, "test/harness/saga-spike-node.ts");

	/** Call the caller of the spike; reject on an answer that is not 2xx. */
	async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
		const response = await fetch(new URL(path, caller), {
			method,
			...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
		});
		if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
		return response.json();
	}

	/** Call until the call succeeds: right after a node starts, the gateway can refuse a call. */
	async function callUntilOk(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
		let answer: unknown;
		await engine.until(async () => ((answer = await call(method, path, body)), true), 120_000, `${method} ${path}`);
		return answer;
	}

	const status = (key: string) => call("GET", `/status?key=${encodeURIComponent(key)}`);
	const job = (key: string) => call("GET", `/job?key=${encodeURIComponent(key)}`);
	const completed = (key: string, ms: number) =>
		engine.until(async () => (await status(key))._tag === "Completed", ms, `the saga run ${key} to complete`);

	beforeAll(async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-rivet-saga-"));
		// The engine notices a killed node after 5 s.
		engine = await RivetEngine.start(folder, { nodeLostMs: 5_000 });
		env = { ...globalThis.process.env, ...engine.env };
		node = await startNode();
		caller = (await engine.spawn(["test/harness/saga-spike-caller.ts"], env, /listening on (\S+)/)).match[1]!;
	}, 120_000);

	afterAll(async () => {
		await engine?.stop();
		if (folder) await rm(folder, { recursive: true, force: true });
	});

	it("completes a saga with a Forge write, a session prompt and a command on a pool of one node", async () => {
		const key = "spike/rivet-1";
		await callUntilOk("POST", "/start", { key, wait: false });
		await completed(key, 90_000);

		expect(await status(key)).toEqual({ _tag: "Completed", result: { text: ANSWER } });
		expect(outside.commentsOf(key)).toHaveLength(1);
		expect(await job(key)).toEqual({ answers: 1, pings: 0 });
	}, 120_000);

	it("completes a saga after a SIGKILL of its node during the session activity, with one Forge write and one model answer", async () => {
		const key = "spike/rivet-2";
		const answersBefore = outside.modelAnswers;
		const held = outside.hold();
		await callUntilOk("POST", "/start", { key, wait: false });
		await held.reached;

		const killed = Date.now();
		await stopProcess(node);
		node = await startNode();
		const up = Date.now();
		await completed(key, 220_000);
		const done = Date.now();
		console.log(`[saga spike] resume after SIGKILL: ${done - killed} ms from the kill, ${done - up} ms from the new node`);

		expect(await status(key)).toEqual({ _tag: "Completed", result: { text: ANSWER } });
		expect(outside.commentsOf(key)).toHaveLength(1);
		// The held model call never answers; the session makes it again on the new node, and that call answers.
		expect(outside.modelAnswers - answersBefore).toBe(1);
		expect(await job(key)).toEqual({ answers: 1, pings: 0 });
	}, 300_000);

	it("delivers a DurableDeferred signal and a scheduled command to a saga after a SIGKILL of its node", async () => {
		const key = "spike/rivet-3";
		await callUntilOk("POST", "/start", { key, wait: true });
		await engine.until(async () => (await job(key)).answers === 1, 60_000, "the answer of the saga run");
		// The `arm` activity schedules the `Ping` right after the answer.
		await new Promise((resolve) => setTimeout(resolve, 2_000));

		const killed = Date.now();
		await stopProcess(node);
		node = await startNode();
		// The signal goes after the restart, and the scheduled `Ping` is due after it too.
		await callUntilOk("POST", "/go", { key, value: "now" });
		await completed(key, 220_000);
		console.log(`[saga spike] signal and scheduled command after SIGKILL: completed ${Date.now() - killed} ms after the kill`);

		expect(await status(key)).toEqual({ _tag: "Completed", result: { text: `${ANSWER}/now/1` } });
		expect(await job(key)).toEqual({ answers: 1, pings: 1 });
		expect(outside.commentsOf(key)).toHaveLength(1);
	}, 300_000);
});

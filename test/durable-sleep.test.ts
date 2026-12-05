import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defineWorkflow, type DurableRuntime, type Json, openDurableRuntime, type Workflow } from "../src/durable/durable.ts";
import { INSTANCE_PAYS, type InstanceModels } from "../src/models/models.ts";
import { TestClock } from "./harness/test-clock.ts";

/** What each step of a test workflow saw: its name and the events it took. */
type Seen = { step: string; events: Json[] };

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("until: timed out");
		await pause(20);
	}
}

describe("A Run that sleeps", () => {
	let folder: string | undefined;
	let runtime: DurableRuntime | undefined;
	const reports: unknown[] = [];
	afterEach(async () => {
		await runtime?.close();
		runtime = undefined;
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
		reports.length = 0;
	});

	async function open(workflow: Workflow<Json, Json>, clock: TestClock): Promise<DurableRuntime> {
		folder = await mkdtemp(join(tmpdir(), "open-ship-durable-"));
		// The workflows of these tests make no model call.
		runtime = await openDurableRuntime({
			dataDir: folder,
			models: { paidBy: async () => INSTANCE_PAYS, instanceMayPay: () => true } as unknown as InstanceModels,
			workflows: [workflow],
			outputs: [],
			clock,
			onError: (report) => reports.push(report),
		});
		return runtime;
	}

	it("sleeps again after a timed wake with no event, and an event after that wakes it", async () => {
		const seen: Seen[] = [];
		const workflow = defineWorkflow<Json, Json>({
			name: "test.timed-sleeper",
			version: 1,
			start: "nap",
			initial: () => null,
			steps: {
				async nap(_input, state, run) {
					const events = await run.events();
					seen.push({ step: "nap", events });
					if (events.length > 0) return { done: true };
					return { next: "nap", state, sleep: { until: run.now() + 1_000 } };
				},
			},
		});
		const clock = new TestClock();
		const rt = await open(workflow, clock);
		expect(await rt.startRun(workflow, { name: "sleeper", requestId: "start", input: null })).toBe("started");
		await until(() => seen.length === 1);
		await pause(100);

		// Two timed wakes with no event: the Run sleeps again after each one.
		for (const count of [2, 3]) {
			clock.advance(1_500);
			await until(() => seen.length === count);
			await pause(100);
		}

		expect(await rt.signalRun("sleeper", "event-1", { text: "hello" })).toBe("delivered");
		await until(() => seen.length === 4);
		expect(seen.map((s) => s.events)).toEqual([[], [], [], [{ text: "hello" }]]);
		expect(reports).toEqual([]);
	});

	it("does not sleep when an event came while its step ran, and the next step takes the event", async () => {
		const seen: Seen[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const workflow = defineWorkflow<Json, Json>({
			name: "test.busy-sleeper",
			version: 1,
			start: "work",
			initial: () => null,
			steps: {
				async work(_input, state, run) {
					seen.push({ step: "work", events: await run.events() });
					await gate;
					return { next: "take", state, sleep: {} };
				},
				async take(_input, _state, run) {
					seen.push({ step: "take", events: await run.events() });
					return { done: true };
				},
			},
		});
		const rt = await open(workflow, new TestClock());
		await rt.startRun(workflow, { name: "busy", requestId: "start", input: null });
		await until(() => seen.length === 1);

		expect(await rt.signalRun("busy", "event-1", { text: "while busy" })).toBe("delivered");
		release();
		await until(() => seen.length === 2);
		expect(seen).toEqual([
			{ step: "work", events: [] },
			{ step: "take", events: [{ text: "while busy" }] },
		]);
		expect(reports).toEqual([]);
	});
});

describe("A Run whose commit after a step fails", () => {
	let folder: string | undefined;
	let runtime: DurableRuntime | undefined;
	afterEach(async () => {
		await runtime?.close();
		runtime = undefined;
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
	});

	it("runs the fail hook and ends the Run", async () => {
		const failed: string[] = [];
		const reports: unknown[] = [];
		const workflow = defineWorkflow<Json, Json>({
			name: "test.bad-commit",
			version: 1,
			start: "work",
			initial: () => null,
			steps: {
				async work() {
					// The commit cannot save this state: JSON has no BigInt.
					return { next: "work", state: { count: 1n } as unknown as Json, sleep: {} };
				},
			},
			async fail(_input, _state, _run, error) {
				failed.push(error instanceof Error ? error.message : String(error));
			},
		});
		folder = await mkdtemp(join(tmpdir(), "open-ship-durable-"));
		runtime = await openDurableRuntime({
			dataDir: folder,
			models: { paidBy: async () => INSTANCE_PAYS, instanceMayPay: () => true } as unknown as InstanceModels,
			workflows: [workflow],
			outputs: [],
			clock: new TestClock(),
			onError: (report) => reports.push(report),
		});
		await runtime.startRun(workflow, { name: "bad", requestId: "start", input: null });
		await until(() => failed.length === 1);
		expect(failed[0]).toMatch(/bigint/i);
		// The Run ended as failed: it takes no more events.
		await until(() => reports.length > 0);
		await pause(100);
		expect(await runtime.signalRun("bad", "event-1", { text: "late" })).toBe("no-run");
	});
});

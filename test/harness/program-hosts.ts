// The in-memory hosts that the Instance test harness boots the Instance program on: the Domain model in memory, the
// AI sessions on an object host in memory, a stand-in for the Rivet engine that a test can take down, and the Effect clock of the test.
import * as Domain from "@alchemy.run/domain";
import * as DomainInMemory from "@alchemy.run/domain/InMemory";
import * as Pi from "@alchemy.run/pi";
import * as Option from "effect/Option";
// The Pi harness stores its sessions with the pi-durable version that @alchemy.run/pi pins, not the one of the Instance.
import { MemoryStorage } from "pi-durable-harness/storage/memory";
import {
	bindState,
	type ListOptions,
	type Namespace,
	ObjectHost,
	ObjectState,
	type ObjectStateShape,
	type ObjectStorage,
	reportDefects,
	type Stub,
} from "alchemy/Workers/ObjectHost";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { WorkflowEngine } from "effect/workflow";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { ControlPlane } from "../../src/program/control-plane.ts";
import { instanceOfKey } from "../../src/program/instance-id.ts";
import { ObjectName } from "../../src/program/review-agents.ts";
import { sessionDriver } from "../../src/program/steward-work.ts";
import { type CutRun, HostStops } from "../../src/program/saga-runs.ts";
import type { TestClock } from "./test-clock.ts";

/**
 * The hosts of the Instances in `instances`, all in this process. `kept`: the state that outlives a stop of the
 * Instance, as a data volume does (see `KeptState`); default none, so each boot starts empty. `clock`: the Instance
 * clock of the test, which the Effect clock of the program follows; default the system clock.
 */
export function inMemoryHosts(options: { readonly instances: ReadonlySet<string>; readonly kept?: KeptState; readonly clock?: TestClock }) {
	const { kept, clock } = options;
	const hosts = Layer.mergeAll(kept?.domain.layer ?? Domain.InMemory, inMemoryObjectHost(options.instances, kept?.objects));
	return clock === undefined ? hosts : Layer.merge(hosts, Layer.succeed(Clock.Clock, effectClockOf(clock)));
}

/**
 * The Effect clock on the Instance clock of a test. Its time runs with the system clock, plus each move of the test.
 * A sleep ends after its time in real time, or at once when the test moves the clock past it. So the retries of a saga
 * step (1 s, then 5 s) run as on a real host, and a wait of days ends when the test moves the clock.
 */
export function effectClockOf(clock: TestClock): Clock.Clock {
	const nanos = () => BigInt(clock.now()) * 1_000_000n;
	return {
		currentTimeMillisUnsafe: () => clock.now(),
		currentTimeMillis: Effect.sync(() => clock.now()),
		currentTimeNanosUnsafe: nanos,
		currentTimeNanos: Effect.sync(nanos),
		monotonicTimeNanosUnsafe: nanos,
		monotonicTimeNanos: Effect.sync(nanos),
		sleep: (duration) =>
			Effect.callback<void>((resume) => {
				const disarm = clock.setTimer(() => resume(Effect.void), Duration.toMillis(duration), true);
				return Effect.sync(disarm);
			}),
	};
}

/**
 * The state of the in-memory hosts that a test Instance keeps across a stop and a boot, as a data volume keeps it on a
 * real host: the Domain platform with its aggregates, scheduled commands and deliveries, the storage of each object,
 * and the Pi storage of each agent session. The Domain platform runs its scheduled commands on `now`, the Instance
 * clock, so a Run that sleeps wakes when a test moves the clock.
 */
export class KeptState {
	readonly domain: InMemoryDomain;
	/** The Instance booted on this state before. */
	booted = false;
	readonly objects = new Map<string, Map<string, unknown>>();
	/** The stops of the saga activities, and the saga runs that a stop cut off. */
	readonly sagas = new SagaStops();
	readonly #pi = new Map<string, object>();

	constructor(now: () => number) {
		this.domain = DomainInMemory.make({ now });
	}

	/** Pi storage for the agent sessions: one memory store for each session object, kept across boots. */
	get piStorage(): Layer.Layer<Pi.Storage> {
		const kept = this.#pi;
		return Layer.succeed(Pi.Storage, {
			instance: Effect.gen(function* () {
				const own = yield* Effect.serviceOption(ObjectName);
				const name = Option.isSome(own) ? own.value.name : undefined;
				return {
					id: `kept:${name ?? "none"}`,
					evictable: false,
					open: (prefix: string) =>
						Effect.sync(() => {
							if (name === undefined) return new MemoryStorage();
							const key = `${name}|${prefix}`;
							let storage = kept.get(key);
							if (storage === undefined) kept.set(key, (storage = new MemoryStorage()));
							// A harness closes its storage when its Instance stops; the store stays open for the next boot.
							return new Proxy(storage, {
								get: (target, property) => {
									if (property === "close") return async () => {};
									const value = Reflect.get(target, property, target);
									return typeof value === "function" ? value.bind(target) : value;
								},
							});
						}),
				} as never;
			}),
		});
	}
}

/**
 * The stops of the saga activities of the in-memory host. The in-memory platform runs a saga run in a fiber that a
 * stop of the program does not end, so a stop of the harness ends each activity in flight through `HostStops` (see
 * `untilStopped`): the activity keeps no result, and its run is noted in `cut`. The next boot resumes each cut run
 * (`resumeSagas`), as a durable host does after a crash.
 */
export class SagaStops {
	#stopped = Deferred.makeUnsafe<void>();
	/** The saga runs that a stop cut off, and that no boot resumed yet. */
	readonly cut: CutRun[] = [];
	#resume: (() => void) | undefined;
	#markStopped: () => void = () => {};

	/** `HostStops` for one boot of the program. */
	boot(): Layer.Layer<HostStops> {
		const stopped = Deferred.makeUnsafe<void>();
		this.#stopped = stopped;
		let isStopped = false;
		this.#markStopped = () => {
			isStopped = true;
		};
		const cut = (run: CutRun) => {
			this.cut.push(run);
			this.#resume?.();
		};
		return Layer.succeed(HostStops, { stopped: Deferred.await(stopped), isStopped: () => isStopped, cut });
	}

	/**
	 * A run that a stop cuts off after the next boot is up (a saga that a policy started as the Instance stopped) goes
	 * to `resume` at once, as no later boot would resume it.
	 */
	resumeLate(resume: () => void): void {
		this.#resume = resume;
	}

	/** Stop the activities in flight of the current boot. */
	stop(): void {
		this.#resume = undefined;
		this.#markStopped();
		Deferred.doneUnsafe(this.#stopped, Effect.void);
	}
}

/**
 * Resume each saga run that a stop cut off, on the workflow engine of this boot. The engine runs the activities that
 * have no stored result again, with the services of this boot.
 */
export function resumeSagas(kept: KeptState) {
	return Effect.gen(function* () {
		const engine = yield* WorkflowEngine.WorkflowEngine;
		for (const run of kept.sagas.cut.splice(0)) yield* engine.resume(run.workflow, run.executionId);
	});
}

/**
 * Carry on each Steward session of `ids`, as `StewardWork` does. The in-memory platform does not deliver again an event
 * whose policy run a stop cut off, so a boot of the harness calls this; a durable host gives the policy the event again.
 */
export const resumeStewardSessions = (ids: Iterable<string>) =>
	Effect.gen(function* () {
		const drive = yield* sessionDriver;
		for (const id of new Set(ids)) yield* drive(id);
	}).pipe(Effect.orDie);

/** An in-memory Domain platform, and its control: `drain` sends the scheduled commands that are due. */
export type InMemoryDomain = ReturnType<typeof DomainInMemory.make>;

/** A stand-in for the Rivet engine, in memory. It answers until `down` is called. */
export class InMemoryControlPlane {
	#up = true;
	readonly layer: Layer.Layer<ControlPlane> = Layer.succeed(ControlPlane, { answers: Effect.sync(() => this.#up) });

	down(): void {
		this.#up = false;
	}
}

/**
 * An object host in memory, as `AI.layerObjects` needs it: each session in an object of its own, so a harness that is
 * built per object (a model that reads the session key) gets one per session. An object is built on its first call,
 * keeps its storage in a Map, and gets its name as `ObjectName`. Arguments and results are copied, as a call over the
 * wire copies them. An object whose name does not start with the id of one of `instances` and a slash is refused, so
 * that no test passes with a key that two Instances could share.
 */
export function inMemoryObjectHost(instances: ReadonlySet<string>, kept?: Map<string, Map<string, unknown>>): Layer.Layer<ObjectHost> {
	return Layer.effect(
		ObjectHost,
		Effect.gen(function* () {
			const scope = yield* Effect.scope;
			return {
				declare: (className, impl) =>
					Effect.gen(function* () {
						const lock = yield* Semaphore.make(1);
						const objects = new Map<string, Record<string, unknown>>();
						const objectOf = (name: string) =>
							lock.withPermits(1)(
								Effect.suspend(() => {
									const found = objects.get(name);
									if (found) return Effect.succeed(found);
									const instance = instanceOfKey(name);
									if (instance === undefined || !instances.has(instance)) {
										return Effect.die(new Error(`${className} object ${JSON.stringify(name)}: the name does not start with the id of an Instance and a slash`));
									}
									return Effect.gen(function* () {
										// The storage of an object outlives the boot when `kept` holds it.
										const key = `${className}/${name}`;
										let data = kept?.get(key);
										if (data === undefined) {
											data = new Map<string, unknown>();
											kept?.set(key, data);
										}
										const state = yield* objectState(scope, data, (next) => kept?.set(key, next));
										const built = yield* (bindState(impl) as Effect.Effect<Record<string, unknown>, never, ObjectState | Scope.Scope>).pipe(
											Effect.provideService(ObjectState, state),
											Effect.provideService(ObjectName, { name }),
											Effect.provideService(Scope.Scope, scope),
										);
										objects.set(name, built);
										return built;
									});
								}),
							);
						const stub = (name: string): Stub =>
							new Proxy({} as Stub, {
								// A failure comes back as data, as it does from a real host, so the caller does not retry it as a failure in transit.
								get: (_target, method) => (...args: ReadonlyArray<unknown>) =>
									reportDefects(
										Effect.flatMap(objectOf(name), (object) => {
											const run = object[String(method)];
											if (typeof run !== "function") return Effect.die(new Error(`${className} has no method ${String(method)}`));
											return Effect.map(run(...structuredClone(args)) as Effect.Effect<unknown, unknown>, (result) => structuredClone(result));
										}),
									),
							});
						return { getByName: stub } satisfies Namespace;
					}),
			};
		}),
	);
}

/** The state of one object: storage in a Map, a lock for `exclusive`, and background work in the host's scope. */
function objectState(scope: Scope.Scope, initial: Map<string, unknown>, keep: (data: Map<string, unknown>) => void): Effect.Effect<ObjectStateShape> {
	return Effect.gen(function* () {
		const lock = yield* Semaphore.make(1);
		let data = initial;
		const storage = {
			get: (key: string) => Effect.sync(() => structuredClone(data.get(key))),
			put: (key: string | Record<string, unknown>, value?: unknown) =>
				Effect.sync(() => {
					const entries = typeof key === "string" ? { [key]: value } : key;
					for (const [k, v] of Object.entries(entries)) data.set(k, structuredClone(v));
				}),
			delete: (keys: string | ReadonlyArray<string>) =>
				Effect.sync(() => (typeof keys === "string" ? data.delete(keys) : keys.filter((k) => data.delete(k)).length)),
			list: (options: ListOptions = {}) =>
				Effect.sync(() => {
					let keys = [...data.keys()].sort().filter(
						(k) =>
							(options.prefix === undefined || k.startsWith(options.prefix)) &&
							(options.start === undefined || k >= options.start) &&
							(options.startAfter === undefined || k > options.startAfter) &&
							(options.end === undefined || k < options.end),
					);
					if (options.reverse) keys.reverse();
					if (options.limit !== undefined) keys = keys.slice(0, options.limit);
					return new Map(keys.map((k) => [k, structuredClone(data.get(k))]));
				}),
			// Writes inside a transaction commit together: a failure puts the storage back as it was.
			transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
				Effect.suspend(() => {
					const before = new Map(data);
					return Effect.onError(effect, () =>
						Effect.sync(() => {
							data = before;
							keep(data);
						}),
					);
				}),
		} as ObjectStorage;
		return {
			storage,
			exclusive: (effect) => lock.withPermits(1)(effect),
			waitUntil: (effect) => Effect.asVoid(Effect.forkIn(effect, scope)),
		};
	});
}

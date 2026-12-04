// The in-memory hosts that the Instance test harness boots the Instance program on: the Domain model in memory, the
// AI sessions on an object host in memory, a control plane that a test can take down, and the Effect test clock.
import * as InMemory from "@alchemy.run/domain/InMemory";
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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import { ControlPlane } from "../../src/program/control-plane.ts";
import { instanceOfKey } from "../../src/program/instance-id.ts";
import { ObjectName } from "../../src/program/review-agents.ts";

/**
 * The hosts of the Instances in `instances`, all in this process. `now`: the clock of the Domain model, which a
 * scheduled command, such as the wake of a sleeping Steward session, is due by. The default is `Date.now`.
 */
export function inMemoryHosts(options: { readonly instances: ReadonlySet<string>; readonly now?: () => number }) {
	const domain = Layer.suspend(() => InMemory.make(options.now ? { now: options.now } : {}).layer);
	return Layer.mergeAll(domain, inMemoryObjectHost(options.instances), TestClock.layer());
}

/** A control plane in memory. It answers until `down` is called. */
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
export function inMemoryObjectHost(instances: ReadonlySet<string>): Layer.Layer<ObjectHost> {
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
										const state = yield* objectState(scope);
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
function objectState(scope: Scope.Scope): Effect.Effect<ObjectStateShape> {
	return Effect.gen(function* () {
		const lock = yield* Semaphore.make(1);
		let data = new Map<string, unknown>();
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
					return Effect.onError(effect, () => Effect.sync(() => void (data = before)));
				}),
		} as ObjectStorage;
		return {
			storage,
			exclusive: (effect) => lock.withPermits(1)(effect),
			waitUntil: (effect) => Effect.asVoid(Effect.forkIn(effect, scope)),
		};
	});
}

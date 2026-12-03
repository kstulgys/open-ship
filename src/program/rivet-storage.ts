// Pi.Storage on a Rivet Durable Object: Pi Durable's SQLite schema in the actor's own SQLite database. The agent
// sessions of the Instance program keep their conversations here, so a session that a restart cuts off resumes on the
// next node. @alchemy.run/pi ships storage for Cloudflare Durable Objects, a SQLite file and memory, but none for Rivet.
import * as Pi from "@alchemy.run/pi";
// The SQLite storage of the pi-durable that @alchemy.run/pi runs on (1.5), not of the one that Open Ship depends on (1.7):
// the harness reads and writes the records of its own version.
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "../../node_modules/@alchemy.run/pi/node_modules/@earendil-works/pi-durable/dist/storage/sqlite/index.js";
import { SqliteStorage } from "../../node_modules/@alchemy.run/pi/node_modules/@earendil-works/pi-durable/dist/storage/sqlite/index.js";
import { Callbacks } from "alchemy/Callback";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

/** Rivet's DurableObjectState, by its key, so this module does not load RivetKit. */
interface RivetState {
	readonly id: { readonly name: string };
	readonly storage: {
		get<T>(key: string): Effect.Effect<T | undefined>;
		put<T>(key: string, value: T): Effect.Effect<void>;
		readonly sql: { exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]): Effect.Effect<{ toArray(): Effect.Effect<T[]> }> };
		transaction<A, E, R>(effect: Effect.Effect<A, E, R>, options?: { timeout?: string }): Effect.Effect<A, E, R>;
	};
}
const DurableObjectState = Context.Service<RivetState>("Rivet.DurableObjectState");

/** A SQLite facade over the actor's database. Every call waits for the one before it, as the facade requires. */
const facade = (state: RivetState, context: Context.Context<never>): SqliteDatabase => {
	let tail: Promise<unknown> = Promise.resolve();
	const serial = <A>(work: () => Promise<A>): Promise<A> => {
		const next = tail.then(work, work);
		tail = next.catch(() => undefined);
		return next;
	};
	const executor = (run: <A>(effect: Effect.Effect<A>) => Promise<A>): SqliteExecutor => {
		const rows = <T>(sql: string, params: SqliteValue[]) =>
			run(Effect.flatMap(state.storage.sql.exec<Record<string, unknown>>(sql, ...params), (cursor) => cursor.toArray())) as Promise<T[]>;
		return {
			exec: async (sql) => {
				// The actor database runs one statement per call.
				for (const statement of sql.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean)) await rows(statement, []);
			},
			run: async (sql, ...params) => void (await rows(sql, params)),
			runCounted: async (sql, ...params) => {
				await rows(sql, params);
				const [count] = await rows<{ n: number }>("SELECT changes() AS n", []);
				return Number(count?.n ?? 0);
			},
			get: async (sql, ...params) => (await rows<never>(sql, params))[0],
			all: (sql, ...params) => rows(sql, params),
		};
	};
	const outside = executor((effect) => Effect.runPromiseWith(context)(effect));
	return {
		exec: (sql) => serial(() => outside.exec(sql)),
		run: (sql, ...p) => serial(() => outside.run(sql, ...p)),
		runCounted: (sql, ...p) => serial(() => outside.runCounted(sql, ...p)),
		get: (sql, ...p) => serial(() => outside.get(sql, ...p)),
		all: (sql, ...p) => serial(() => outside.all(sql, ...p)),
		transaction: (callback) =>
			serial(() =>
				Effect.runPromiseWith(context)(
					state.storage.transaction(
						Effect.gen(function* () {
							// The transaction's context holds the open transaction: statements run with it go into it.
							const inside = yield* Effect.context<never>();
							return yield* Effect.tryPromise(() => callback(executor((effect) => Effect.runPromiseWith(inside)(effect))));
						}),
					) as Effect.Effect<never>,
				),
			),
		close: async () => {},
	};
};

/**
 * Pi's storage for a session hosted on a Rivet Durable Object. The harness keeps the object's alarm armed through the
 * instance's durable callbacks while Pi has work, so a session whose node died resumes on the next node.
 */
export const RivetStorage: Layer.Layer<Pi.Storage> = Layer.succeed(Pi.Storage, {
	instance: Effect.gen(function* () {
		const state = yield* Effect.serviceOption(DurableObjectState);
		const callbacks = yield* Effect.serviceOption(Callbacks);
		const context = yield* Effect.context<never>();
		if (Option.isNone(state)) {
			// Built outside an object (a caller, or a plan): nothing opens it.
			return {
				id: "",
				evictable: true,
				open: () => Effect.fail(new Pi.PiError({ message: "RivetStorage opens only inside a Rivet Durable Object" })),
			};
		}
		const s = state.value;
		return {
			id: s.id.name,
			evictable: true,
			...(Option.isSome(callbacks) ? { callbacks: Layer.succeed(Callbacks, callbacks.value) } : {}),
			values: {
				get: (key: string) => s.storage.get<string>(`pi-values:${key}`),
				put: (key: string, value: string) => s.storage.put(`pi-values:${key}`, value),
			},
			open: (prefix: string) =>
				Effect.tryPromise({
					try: () => SqliteStorage.open(facade(s, context), { prefix }),
					catch: (cause) => new Pi.PiError({ message: `Rivet storage: ${String(cause)}`, cause }),
				}),
		};
	}),
});


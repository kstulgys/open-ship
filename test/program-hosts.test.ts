// The object host of the Instance test harness, which later tests of the Instance program stand on: one object per
// session, and no object outside an Instance.
import * as AI from "@alchemy.run/ai";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { inMemoryObjectHost } from "./harness/program-hosts.ts";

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

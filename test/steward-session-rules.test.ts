// The rules of a Steward session are rules of the StewardSession aggregate. The Domain prover reads the aggregate and
// checks that no command, with any input, runs a step in a session that ended, records a step other than the one that
// runs, or starts a round in a paused session before it looks again. The functions that change the lists of the state
// are opaque to the prover: no rule reads those lists.
import * as Verify from "@alchemy.run/domain/Verify";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { StewardSession } from "../src/program/steward-session.ts";
import { hasRerun, withAgent, withRefused, withRerun, withSetupScript, withStop } from "../src/program/steward-session-lists.ts";
import { idleWork, inboxAfter, queued, recheckWork, statusAfter, stepWork, wakeWork } from "../src/steward/session-state.ts";

describe("The rules of a Steward session", () => {
	it("are proved for every state and every command", async () => {
		const report = await Effect.runPromise(
			Verify.aggregate(StewardSession, {
				source: new URL("../src/program/steward-session.ts", import.meta.url),
				// The proof covers every state. The search that runs the real code stays at `depth: 2`, sequences of 2 commands.
				// A search at `depth: 3` with `budget: 1_000_000` ran in 135 s and still stopped at its budget. The solver gave
				// up on 2,080 questions, and `Verify.aggregate` has no option that gives the solver more time.
				depth: 2,
				opaque: [idleWork, inboxAfter, queued, recheckWork, statusAfter, stepWork, wakeWork, hasRerun, withAgent, withRefused, withRerun, withSetupScript, withStop],
			}).pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<Verify.AggregateReport, unknown>,
		);
		expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual({
			NothingAfterEnded: "proved",
			OneStepAtATime: "proved",
			PausedWaits: "proved",
		});
	}, 300_000);
});

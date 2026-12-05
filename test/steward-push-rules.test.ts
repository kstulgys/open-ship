// The Steward push rules of ADR 0003 are rules of the StewardPushes aggregate. The Domain prover reads the aggregate and
// checks that no command, with any input, records a push to another branch, a force-push, a tag, a push while no round
// runs, or a push that does not go on top of the head commit of the round.
import * as Verify from "@alchemy.run/domain/Verify";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { StewardPushes } from "../src/program/steward-pushes.ts";

describe("The Steward push rules", () => {
	it("are proved for every state and every push that a model can ask for", async () => {
		const report = await Effect.runPromise(
			Verify.aggregate(StewardPushes, { source: new URL("../src/program/steward-pushes.ts", import.meta.url) }).pipe(
				Effect.provide(NodeServices.layer),
			) as Effect.Effect<Verify.AggregateReport, unknown>,
		);
		expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual({
			OnlyTheHeadBranch: "proved",
			NoForcePush: "proved",
			NoTag: "proved",
			EachPushKeepsTheRules: "proved",
			NoPushAfterEnd: "proved",
			PushOnTopOfHead: "proved",
		});
	}, 120_000);
});

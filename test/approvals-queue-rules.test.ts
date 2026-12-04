// The rule that one evaluation of a pull request runs at a time is a rule of the ApprovalsQueue aggregate. The Domain
// prover reads the aggregate and checks that no command begins a second evaluation while one runs. The queue is a list,
// and the prover proves a rule over a list for short lists only: the rule stands as `checked`, in every sequence of up
// to 3 commands, not as `proved`.
import * as Verify from "@alchemy.run/domain/Verify";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { ApprovalsQueue } from "../src/approvals/approvals-state.ts";

describe("The Approvals queue rules", () => {
	it("are checked for every sequence of commands that the prover runs", async () => {
		const report = await Effect.runPromise(
			Verify.aggregate(ApprovalsQueue, { source: new URL("../src/approvals/approvals-state.ts", import.meta.url) }).pipe(
				Effect.provide(NodeServices.layer),
			) as Effect.Effect<Verify.AggregateReport, unknown>,
		);
		expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual({ AtMostOneEvaluation: "checked" });
	}, 120_000);
});

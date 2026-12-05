// The Domain prover on the whole Instance program model. The callers of the check send the commands that start and
// end the Steward sessions, the Review Runs and the Approvals evaluations, and the explorer runs each sequence it finds
// on the real model in memory, as a story. The story gives every policy a handler that does nothing: the sagas wrap
// the Promise code of the engines, which the prover does not read, and they need the Instance runtime. So the check
// follows no saga, and the test records that. The rules of the aggregates hold in every sequence. The lock file keeps
// each rule as it is written: a rule that is taken out, or that says less, fails the test.
import * as Domain from "@alchemy.run/domain";
import { Story } from "@alchemy.run/domain/Story";
import * as Verify from "@alchemy.run/domain/Verify";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { ApprovalsEvaluations, PolicyChangeStart } from "../src/approvals/approvals-sagas.ts";
import { ClassifierRuns } from "../src/approvals/classifier-sagas.ts";
import { Dispatch } from "../src/program/delivery-inbox.ts";
import { MergeQueueStamps, RepoConfigCheck } from "../src/program/repo-runs.ts";
import { OpenShip } from "../src/program/review-program.ts";
import { ReviewRuns } from "../src/program/review-saga.ts";
import { StewardWork } from "../src/program/steward-work.ts";

class Callers extends Domain.Api("OpenShipCallers", {
	model: OpenShip,
	commands: [
		"StartStewardSession",
		"ReceiveStewardEvent",
		"RecordStewardStep",
		"EndIdleStewardSession",
		"OpenReviewRun",
		"RecordReviewPosted",
		"CompleteReviewCheck",
		"EndReviewRun",
		"RequestApprovals",
		"BeginEvaluation",
		"FinishEvaluation",
	],
}) {}

const POLICIES = [Dispatch, RepoConfigCheck, MergeQueueStamps, StewardWork, ApprovalsEvaluations, PolicyChangeStart, ClassifierRuns, ReviewRuns];
const SAGAS = ["StampMergeGroup", "StewardLook", "StewardRound", "StewardUpdate", "StewardEnd", "EvaluateApprovals", "PolicyChange", "RunClassifier", "ReviewRunSaga"];

describe("The Instance program model", () => {
	it("keeps the rules of its aggregates in every sequence that the explorer runs as a story", async () => {
		const handlers = POLICIES.map((policy) => (policy as unknown as { toLayer: (handler: unknown) => Layer.Layer<never> }).toLayer(Effect.succeed(() => Effect.void)));
		const layer = Layer.mergeAll(...(handlers as [Layer.Layer<never>, ...Layer.Layer<never>[]]));
		const story = Story.make(OpenShip, { layer } as never);
		const report = await Effect.runPromise(
			Verify.model(OpenShip, {
				apis: [Callers],
				story: story as never,
				source: new URL("../src/program/review-program.ts", import.meta.url),
				lock: "./open-ship.model.lock.json",
			}).pipe(
				// The check is not complete (see `undone` below), so `Verify.model` fails with its report.
				Effect.catchTag("NotVerified", (failure) => Effect.succeed(failure.report)),
				Effect.provide(NodeServices.layer),
			) as Effect.Effect<Verify.Report, unknown>,
		);
		expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual({
			"StewardPushes.OnlyTheHeadBranch": "proved",
			"StewardPushes.NoForcePush": "proved",
			"StewardPushes.NoTag": "proved",
			"StewardPushes.EachPushKeepsTheRules": "proved",
			"StewardPushes.NoPushAfterEnd": "proved",
			"StewardPushes.PushOnTopOfHead": "proved",
			// ReceiveStewardEvent has more than 4096 paths, so the prover only checks these rules (`steward-session-rules.test.ts` proves them).
			"StewardSession.NothingAfterEnded": "checked",
			"StewardSession.OneStepAtATime": "checked",
			"StewardSession.PausedWaits": "checked",
			// The rule reads lists that the prover takes as opaque, so it checks the rule and does not prove it.
			"ApprovalsQueue.AtMostOneEvaluation": "checked",
			"ReviewRun.EndedHasOutcome": "proved",
			"ReviewRun.PostedHasFindings": "proved",
			"ReviewRun.PostsOnce": "proved",
			"ReviewRun.CheckCompletesOnce": "proved",
			"ReviewRun.EndedStaysEnded": "proved",
		});
		// The sequences ran on the real model, and none needed a step that a story cannot take.
		expect(report.runs.length).toBeGreaterThan(0);
		expect(report.unrun).toBe(0);
		// What the check leaves undone: it follows no policy and no saga.
		expect(report.undone).toHaveLength(1);
		for (const name of [...POLICIES.map((policy) => (policy as unknown as { name: string }).name), ...SAGAS]) expect(report.undone[0]).toContain(name);
		expect(report.undone[0]).toContain("were not followed");
	}, 600_000);
});

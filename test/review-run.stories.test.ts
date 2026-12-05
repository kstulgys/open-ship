// Stories and rules of the Review Run aggregate: what the ReviewRun saga records of one Review Run. A Run posts its
// review once, completes its Check once, and stays ended, so a saga step that runs again after a restart writes
// nothing twice on the Forge.
import * as Domain from "@alchemy.run/domain";
import { Story } from "@alchemy.run/domain/Story";
import * as Verify from "@alchemy.run/domain/Verify";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { SELF_HOSTED } from "../src/program/instance-id.ts";
import {
	CheckAlreadyCompleted,
	CompleteReviewCheck,
	EndReviewRun,
	OpenReviewRun,
	RecordReviewPosted,
	ReviewAlreadyPosted,
	ReviewCheckCompleted,
	ReviewPosted,
	ReviewRun,
	ReviewRunEnded,
	type ReviewRunFacts,
	ReviewRunOpened,
	reviewRunId,
} from "../src/program/review-run.ts";
import { PullRequest, pullRequestOf } from "../src/program/pull-request.ts";
import {
	FinishReview,
	RequestReview,
	ReviewActive,
	ReviewExists,
	ReviewFinished,
	ReviewRequestHandled,
	ReviewRequested,
	type ReviewRunInput,
} from "../src/program/review-slice.ts";

class ReviewRuns extends Domain.Model("ReviewRuns", { aggregates: [ReviewRun, PullRequest] }) {}

const story = Story.make(ReviewRuns, {});
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps) as Effect.Effect<void, unknown>);

const NAME = "acme/app#7/review/head1";
const ID = reviewRunId(SELF_HOSTED, NAME);
const review = ReviewRun.ref(ID);
const FACTS: ReviewRunFacts = {
	name: NAME,
	pullRequest: "self-hosted/acme/app#7",
	repo: "acme/app",
	number: 7,
	headSha: "head1",
	baseRef: "main",
	level: "standard",
	check: NAME,
	paidBy: JSON.stringify({ type: "instance" }),
	startedAt: 1_000,
};
const FINDINGS = JSON.stringify([{ path: "src/a.ts", line: 2, severity: "important", body: "Wrong.", inline: true }]);

describe("The Review Run aggregate", () => {
	it("opens once for its Run", () =>
		run(
			Story.when(new OpenReviewRun({ reviewRun: ID, run: FACTS })),
			Story.then(review, new ReviewRunOpened({ run: FACTS })),
			Story.when(new OpenReviewRun({ reviewRun: ID, run: FACTS })),
			Story.then(review),
		));

	it("posts its review once", () =>
		run(
			Story.given(review, new ReviewRunOpened({ run: FACTS })),
			Story.when(new RecordReviewPosted({ reviewRun: ID, findings: FINDINGS })),
			Story.then(review, new ReviewPosted({ findings: FINDINGS })),
			Story.when(new RecordReviewPosted({ reviewRun: ID, findings: FINDINGS })),
			Story.rejected(new ReviewAlreadyPosted()),
		));

	it("completes its Check once", () =>
		run(
			Story.given(review, new ReviewRunOpened({ run: FACTS })),
			Story.when(new CompleteReviewCheck({ reviewRun: ID })),
			Story.then(review, new ReviewCheckCompleted({})),
			Story.when(new CompleteReviewCheck({ reviewRun: ID })),
			Story.rejected(new CheckAlreadyCompleted()),
		));

	it("ends once, and posts nothing after it ended", () =>
		run(
			Story.given(review, new ReviewRunOpened({ run: FACTS })),
			Story.when(new EndReviewRun({ reviewRun: ID, outcome: "stopped", at: 2_000 })),
			Story.then(review, new ReviewRunEnded({ run: NAME, outcome: "stopped", at: 2_000 })),
			Story.when(new EndReviewRun({ reviewRun: ID, outcome: "done", at: 3_000 })),
			Story.then(review),
			Story.when(new RecordReviewPosted({ reviewRun: ID, findings: FINDINGS })),
			Story.rejected(new ReviewAlreadyPosted()),
			Story.state(review, { status: "Ended", outcome: "stopped", endedAt: 2_000 }),
		));
});

describe("The Review Run rules", () => {
	it("are proved for every state and every command", async () => {
		const report = await Effect.runPromise(
			Verify.aggregate(ReviewRun, { source: new URL("../src/program/review-run.ts", import.meta.url) }).pipe(
				Effect.provide(NodeServices.layer),
			) as Effect.Effect<Verify.AggregateReport, unknown>,
		);
		expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual({
			EndedHasOutcome: "proved",
			PostedHasFindings: "proved",
			PostsOnce: "proved",
			CheckCompletesOnce: "proved",
			EndedStaysEnded: "proved",
		});
	}, 120_000);
});

const PR_ID = pullRequestOf(SELF_HOSTED, "acme/app#7")!;
const pr = PullRequest.ref(PR_ID);
const INPUT: ReviewRunInput = { owner: "acme", repo: "app", number: 7, title: "Fix", body: "", headSha: "head1", baseRef: "main", level: "standard", reuse: false };
const PAID = JSON.stringify({ type: "instance" });
const request = (requestId: string, again: "never" | "when-idle" = "never") =>
	new RequestReview({ pullRequest: PR_ID, name: NAME, requestId, again, input: INPUT, paidBy: PAID, at: 1_000 });
const requested = (run: string, requestId: string, count: number) =>
	new ReviewRequested({ run, name: NAME, requestId, count, input: INPUT, paidBy: PAID, at: 1_000 });

describe("The review slice of the pull request aggregate", () => {
	it("starts a Review Run and replies with its name", () =>
		run(Story.when(request("d-1")), Story.then(pr, requested(NAME, "d-1", 1)), Story.replied({ run: NAME })));

	it("starts nothing for a webhook delivery that started a Review before", () =>
		run(Story.given(pr, requested(NAME, "d-1", 1)), Story.when(request("d-1", "when-idle")), Story.rejected(new ReviewRequestHandled())));

	it("starts nothing for a Run name that exists, unless the request asks for another Run", () =>
		run(Story.given(pr, requested(NAME, "d-1", 1)), Story.when(request("d-2")), Story.rejected(new ReviewExists())));

	it("starts the next Run of a name only when its latest Run finished, and numbers it", () =>
		run(
			Story.given(pr, requested(NAME, "d-1", 1)),
			Story.when(request("d-2", "when-idle")),
			Story.rejected(new ReviewActive()),
			Story.when(new FinishReview({ pullRequest: PR_ID, run: NAME })),
			Story.then(pr, new ReviewFinished({ run: NAME })),
			Story.when(request("d-3", "when-idle")),
			Story.then(pr, requested(`${NAME}/2`, "d-3", 2)),
			Story.replied({ run: `${NAME}/2` }),
		));
});

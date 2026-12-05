// The Review Run aggregate: the facts of one Review Run, keyed by `<Instance id>/<Run name>`. The ReviewRun saga
// (`review-saga.ts`) carries the Run out and records here what it did: the Check it wrote, the review it posted with
// its Findings, and how it ended. The state has a fixed shape with no list, so the prover proves the rules. The rules
// are what the Forge must see: a Run posts its review once, completes its Check once, and stays ended.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { REVIEW_LEVELS } from "../instance-config/instance-config.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";

/** The Run kind of a Review on the dashboard and in the Run list: the workflow name of the step engine before. */
export const REVIEW_KIND = "openship.review";

/** The id of the Review Run aggregate of the Run `run` of an Instance. */
export function reviewRunId(instance: InstanceId, run: string): string {
	return objectKey(instance, run);
}

/** `Idle`: no Run opened it. `Running`: the Run works. `Posted`: the Run posted its review. `Ended`: the Run ended. */
export const ReviewRunStatus = Schema.Literals(["Idle", "Running", "Posted", "Ended"]);

/** How a Review Run ended. `stopped`: a Spend limit, a refused payment or a Run that nothing pays for ended it. */
export const ReviewRunOutcome = Schema.Literals(["done", "failed", "stopped"]);

/** What the Run of the aggregate reviews, and who pays, as the start decided it. */
export const ReviewRunFacts = Schema.Struct({
	/** The Run name, such as `owner/repo#12/review/<sha>` or `.../2`. */
	name: Schema.String,
	/** The id of the pull request aggregate. */
	pullRequest: Schema.String,
	repo: Schema.String,
	number: Schema.Number,
	headSha: Schema.String,
	/** The base branch, where the Repo config with the Spend limits is read; `null` for none. */
	baseRef: Schema.NullOr(Schema.String),
	level: Schema.Literals(REVIEW_LEVELS),
	/** The external ID of the Review Check that the Run writes. */
	check: Schema.String,
	/** What pays for the model calls of the Run (`PaidBy`), as JSON text. */
	paidBy: Schema.String,
	startedAt: Schema.NullOr(Schema.Number),
});
export type ReviewRunFacts = typeof ReviewRunFacts.Type;

export const ReviewRunState = Schema.Struct({
	status: ReviewRunStatus,
	run: Schema.NullOr(ReviewRunFacts),
	outcome: Schema.NullOr(ReviewRunOutcome),
	/** The id of the Review Check on the Forge, once the Run wrote it. */
	checkId: Schema.NullOr(Schema.Number),
	/** The Run completed its Check. */
	checkCompleted: Schema.Boolean,
	/** The Findings that the Run recorded when it posted its review, as JSON text: its own and the open ones of earlier Reviews. */
	findings: Schema.NullOr(Schema.String),
	endedAt: Schema.NullOr(Schema.Number),
});
export type ReviewRunState = typeof ReviewRunState.Type;

export const INITIAL_REVIEW_RUN: ReviewRunState = {
	status: "Idle",
	run: null,
	outcome: null,
	checkId: null,
	checkCompleted: false,
	findings: null,
	endedAt: null,
};

export class ReviewRunOpened extends Domain.Event("ReviewRunOpened", { run: ReviewRunFacts }) {}
export class ReviewCheckRecorded extends Domain.Event("ReviewCheckRecorded", { checkId: Schema.Number }) {}
export class ReviewPosted extends Domain.Event("ReviewPosted", { findings: Schema.String }) {}
export class ReviewCheckCompleted extends Domain.Event("ReviewCheckCompleted", {}) {}
export class ReviewRunEnded extends Domain.Event("ReviewRunEnded", { run: Schema.String, outcome: ReviewRunOutcome, at: Schema.NullOr(Schema.Number) }) {}

/** The Run posted its review before, or it ended: it posts nothing more. */
export class ReviewAlreadyPosted extends Domain.Rejection("ReviewAlreadyPosted") {}
/** The Run completed its Check before. */
export class CheckAlreadyCompleted extends Domain.Rejection("CheckAlreadyCompleted") {}

/** Open the aggregate for its Run. A Run opens once: a second open records nothing. */
export class OpenReviewRun extends Domain.Command("OpenReviewRun", {
	input: { reviewRun: Schema.String, run: ReviewRunFacts },
	events: [ReviewRunOpened],
}) {}

/** The Run wrote its Review Check, with this id. */
export class RecordReviewCheck extends Domain.Command("RecordReviewCheck", {
	input: { reviewRun: Schema.String, checkId: Schema.Number },
	events: [ReviewCheckRecorded],
}) {}

/** The Run posted its review, with these Findings (JSON text). */
export class RecordReviewPosted extends Domain.Command("RecordReviewPosted", {
	input: { reviewRun: Schema.String, findings: Schema.String },
	events: [ReviewPosted],
	rejects: [ReviewAlreadyPosted],
}) {}

/** The Run completed its Review Check. */
export class CompleteReviewCheck extends Domain.Command("CompleteReviewCheck", {
	input: { reviewRun: Schema.String },
	events: [ReviewCheckCompleted],
	rejects: [CheckAlreadyCompleted],
}) {}

/** The Run ended. A Run that ended, or never opened, records nothing. */
export class EndReviewRun extends Domain.Command("EndReviewRun", {
	input: { reviewRun: Schema.String, outcome: ReviewRunOutcome, at: Schema.NullOr(Schema.Number) },
	events: [ReviewRunEnded],
}) {}

/** Whether the Run works: it opened and did not end. */
function working(state: ReviewRunState): boolean {
	return state.status === "Running" || state.status === "Posted";
}

export class ReviewRun extends Domain.Aggregate("ReviewRun", {
	id: Schema.String,
	state: ReviewRunState,
	initial: INITIAL_REVIEW_RUN,
	commands: [OpenReviewRun, RecordReviewCheck, RecordReviewPosted, CompleteReviewCheck, EndReviewRun],
	keyOf: (command) => command.reviewRun,
	decide: {
		OpenReviewRun: (state, { run }) => (state.status === "Idle" ? [new ReviewRunOpened({ run })] : []),
		RecordReviewCheck: (state, { checkId }) => (working(state) ? [new ReviewCheckRecorded({ checkId })] : []),
		RecordReviewPosted: (state, { findings }) => (state.status === "Running" ? [new ReviewPosted({ findings })] : new ReviewAlreadyPosted()),
		CompleteReviewCheck: (state) => (state.checkCompleted ? new CheckAlreadyCompleted() : [new ReviewCheckCompleted({})]),
		EndReviewRun: (state, { outcome, at }) =>
			working(state) && state.run !== null ? [new ReviewRunEnded({ run: state.run.name, outcome, at })] : [],
	},
	evolve: {
		ReviewRunOpened: (state, { run }) => ({ ...state, status: "Running" as const, run }),
		ReviewCheckRecorded: (state, { checkId }) => ({ ...state, checkId }),
		ReviewPosted: (state, { findings }) => ({ ...state, status: "Posted" as const, findings }),
		ReviewCheckCompleted: (state) => ({ ...state, checkCompleted: true }),
		ReviewRunEnded: (state, { outcome, at }) => ({ ...state, status: "Ended" as const, outcome, endedAt: at }),
	},
	invariants: {
		EndedHasOutcome: (state) => state.status !== "Ended" || state.outcome !== null,
		PostedHasFindings: (state) => state.status !== "Posted" || state.findings !== null,
	},
	transitions: {
		PostsOnce: ({ before, events }) => before.status === "Running" || !events.some((event) => event._tag === "ReviewPosted"),
		CheckCompletesOnce: ({ before, events }) => !before.checkCompleted || !events.some((event) => event._tag === "ReviewCheckCompleted"),
		EndedStaysEnded: ({ before, after }) => before.status !== "Ended" || after.status === "Ended",
	},
}) {}

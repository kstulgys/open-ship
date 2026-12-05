// The review slice of the pull request aggregate: the facts of the Reviews of one pull request that outlive one Review
// Run. The slice keeps:
// - which Review Runs started and which still run, so a request starts at most one;
// - the Review subscription and the last Review (Reuse);
// - the newest Review Run of each head commit;
// - the Review level and the answer time of each Review Check;
// - the Finding threads that a follow-up disproved, and the threads that each Run resolved.
// The pull request aggregate holds the slice. This module gives its schema, its commands and events, and the rules of a
// start.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { REVIEW_LEVELS } from "../instance-config/instance-config.ts";

const ReviewLevel = Schema.Literals(REVIEW_LEVELS);

/** What a Review Run reviews: the pull request, its head commit, the Review level and how it started. */
export const ReviewRunInput = Schema.Struct({
	owner: Schema.String,
	repo: Schema.String,
	number: Schema.Number,
	title: Schema.String,
	body: Schema.String,
	headSha: Schema.String,
	/** The base branch, where the Review instructions and the Repo config with the Spend limits are read. */
	baseRef: Schema.optional(Schema.String),
	level: ReviewLevel,
	/** An automatic Review: Reuse, and a Review of only the change since the last Review. */
	reuse: Schema.Boolean,
	/** The external ID of the Check that a person asked to run again; the Review writes that Check, not a new one. */
	check: Schema.optional(Schema.String),
});
export type ReviewRunInput = typeof ReviewRunInput.Type;

/** The last Review of a pull request that ran its Lenses and has a result: Reuse reads it. */
export const LastReview = Schema.Struct({
	headSha: Schema.String,
	diffHash: Schema.String,
	output: Schema.Struct({ title: Schema.String, summary: Schema.String, text: Schema.optional(Schema.String) }),
	runName: Schema.optional(Schema.String),
	level: Schema.optional(ReviewLevel),
	/** The open Important Finding threads when the Review completed: a resolved one makes the next Review run again. */
	importantThreads: Schema.optional(Schema.Array(Schema.String)),
});
export type LastReview = typeof LastReview.Type;

export const ReviewSlice = Schema.Struct({
	/** The login of the person whose `@open-ship review always` subscription pays for Reviews on push; `null` for none. */
	subscription: Schema.NullOr(Schema.String),
	last: Schema.NullOr(LastReview),
	/** The newest Review Run of each head commit that recorded its Findings, by head commit. */
	newest: Schema.Record(Schema.String, Schema.String),
	/** The Review level and the answer time (epoch milliseconds) of each Review Check, by its external ID. */
	checks: Schema.Record(Schema.String, Schema.Struct({ level: Schema.optional(ReviewLevel), answeredAt: Schema.optional(Schema.Number) })),
	/** The Finding threads that a follow-up disproved, with the number of comments each had then. */
	disproved: Schema.Record(Schema.String, Schema.Number),
	/** The Finding threads of earlier Reviews that each Review Run resolved, by Run name. */
	resolved: Schema.Record(Schema.String, Schema.Array(Schema.String)),
	/** For each Run name that started: how many Runs it has, and the latest (`<name>/<count>`). */
	series: Schema.Record(Schema.String, Schema.Struct({ count: Schema.Number, latest: Schema.String })),
	/** The Review Runs that run now. */
	running: Schema.Array(Schema.String),
});
export type ReviewSlice = typeof ReviewSlice.Type;

export const EMPTY_REVIEW: ReviewSlice = { subscription: null, last: null, newest: {}, checks: {}, disproved: {}, resolved: {}, series: {}, running: [] };

/** A Review Run started: `run` is `name`, or `<name>/<count>` for a Run that a person asked for again. */
export class ReviewRequested extends Domain.Event("ReviewRequested", {
	run: Schema.String,
	name: Schema.String,
	requestId: Schema.String,
	count: Schema.Number,
	input: ReviewRunInput,
	/** What pays for the model calls of the Run (`PaidBy`), as JSON text. */
	paidBy: Schema.String,
	at: Schema.NullOr(Schema.Number),
}) {}
export class ReviewFinished extends Domain.Event("ReviewFinished", { run: Schema.String }) {}
export class ReviewLevelSet extends Domain.Event("ReviewLevelSet", { externalId: Schema.String, level: ReviewLevel }) {}
export class ReviewAnswered extends Domain.Event("ReviewAnswered", { externalId: Schema.String, at: Schema.Number, last: Schema.NullOr(LastReview) }) {}
export class NewestReviewSet extends Domain.Event("NewestReviewSet", { headSha: Schema.String, run: Schema.String }) {}
export class ThreadDisproved extends Domain.Event("ThreadDisproved", { threadId: Schema.String, comments: Schema.Number }) {}
export class ReviewThreadsResolved extends Domain.Event("ReviewThreadsResolved", { run: Schema.String, threads: Schema.Array(Schema.String) }) {}
export class ReviewSubscriptionSet extends Domain.Event("ReviewSubscriptionSet", { payer: Schema.NullOr(Schema.String) }) {}

/** The request ID started a Review before: GitHub delivered the webhook again. */
export class ReviewRequestHandled extends Domain.Rejection("ReviewRequestHandled") {}
/** A Review Run of this name exists, and the request does not ask for another. */
export class ReviewExists extends Domain.Rejection("ReviewExists") {}
/** The latest Review Run of this name still runs. */
export class ReviewActive extends Domain.Rejection("ReviewActive") {}

/**
 * Start a Review Run. `again: "never"`: a Run of this name that exists blocks the start. `"when-idle"`: when the latest
 * Run of the name ended, start another one, named `<name>/2` and so on.
 */
export class RequestReview extends Domain.Command("RequestReview", {
	input: {
		pullRequest: Schema.String,
		name: Schema.String,
		requestId: Schema.String,
		again: Schema.Literals(["never", "when-idle"]),
		input: ReviewRunInput,
		paidBy: Schema.String,
		at: Schema.NullOr(Schema.Number),
	},
	events: [ReviewRequested],
	rejects: [ReviewRequestHandled, ReviewExists, ReviewActive],
	reply: { run: Schema.String },
}) {}

/** The Review Run ended: a later request may start the next Run of its name. */
export class FinishReview extends Domain.Command("FinishReview", { input: { pullRequest: Schema.String, run: Schema.String }, events: [ReviewFinished] }) {}

/** The Review that writes the Review Check `externalId` runs at this Review level. */
export class SetReviewLevel extends Domain.Command("SetReviewLevel", {
	input: { pullRequest: Schema.String, externalId: Schema.String, level: ReviewLevel },
	events: [ReviewLevelSet],
}) {}

/** The Review that writes the Check `externalId` answered at `at`; `last` is the Review that Reuse builds on next. */
export class RecordReviewAnswer extends Domain.Command("RecordReviewAnswer", {
	input: { pullRequest: Schema.String, externalId: Schema.String, at: Schema.Number, last: Schema.NullOr(LastReview) },
	events: [ReviewAnswered],
}) {}

/** The Review Run `run` recorded the Findings of the head commit `headSha`. */
export class SetNewestReview extends Domain.Command("SetNewestReview", {
	input: { pullRequest: Schema.String, headSha: Schema.String, run: Schema.String },
	events: [NewestReviewSet],
}) {}

/** A follow-up disproved the Finding thread `threadId`, which had `comments` comments. */
export class RecordDisprovedThread extends Domain.Command("RecordDisprovedThread", {
	input: { pullRequest: Schema.String, threadId: Schema.String, comments: Schema.Number },
	events: [ThreadDisproved],
}) {}

/** The Review Run `run` resolves these Finding threads of earlier Reviews. */
export class RecordResolvedThreads extends Domain.Command("RecordResolvedThreads", {
	input: { pullRequest: Schema.String, run: Schema.String, threads: Schema.Array(Schema.String) },
	events: [ReviewThreadsResolved],
}) {}

/** Subscribe the pull request to Reviews on push, paid by `payer`; `null` ends the subscription. */
export class SetReviewSubscription extends Domain.Command("SetReviewSubscription", {
	input: { pullRequest: Schema.String, payer: Schema.NullOr(Schema.String) },
	events: [ReviewSubscriptionSet],
}) {}

/** The commands of the review slice, for the `commands` of the pull request aggregate. */
export const REVIEW_COMMANDS = [RequestReview, FinishReview, SetReviewLevel, RecordReviewAnswer, SetNewestReview, RecordDisprovedThread, RecordResolvedThreads, SetReviewSubscription] as const;

/**
 * Why a request to start a Review Run would start nothing; `undefined` when it would start one. `handled`: the request
 * ID started a Run before, inside the retention window.
 */
export function reviewStartBlocked(
	review: ReviewSlice | undefined,
	handled: boolean,
	request: { readonly name: string; readonly again: "never" | "when-idle" },
): "duplicate-request" | "run-exists" | "run-active" | undefined {
	if (handled) return "duplicate-request";
	const series = review?.series[request.name];
	if (series === undefined) return undefined;
	if (request.again !== "when-idle") return "run-exists";
	return review!.running.includes(series.latest) ? "run-active" : undefined;
}

/** Decide a `RequestReview`; `handled` as `reviewStartBlocked` takes it. */
export function decideRequestReview(review: ReviewSlice | undefined, handled: boolean, command: RequestReview) {
	const blocked = reviewStartBlocked(review, handled, command);
	if (blocked === "duplicate-request") return new ReviewRequestHandled();
	if (blocked === "run-exists") return new ReviewExists();
	if (blocked === "run-active") return new ReviewActive();
	const { name, requestId, input, paidBy, at } = command;
	const count = (review?.series[name]?.count ?? 0) + 1;
	return [new ReviewRequested({ run: count === 1 ? name : `${name}/${count}`, name, requestId, count, input, paidBy, at })];
}

/** The decisions of the review slice that need no more than the slice. */
export const reviewDecide = {
	FinishReview: (review: ReviewSlice | undefined, { run }: FinishReview) => (review?.running.includes(run) ? [new ReviewFinished({ run })] : []),
	SetReviewLevel: (_review: ReviewSlice | undefined, { externalId, level }: SetReviewLevel) => [new ReviewLevelSet({ externalId, level })],
	RecordReviewAnswer: (_review: ReviewSlice | undefined, { externalId, at, last }: RecordReviewAnswer) => [new ReviewAnswered({ externalId, at, last })],
	SetNewestReview: (_review: ReviewSlice | undefined, { headSha, run }: SetNewestReview) => [new NewestReviewSet({ headSha, run })],
	RecordDisprovedThread: (_review: ReviewSlice | undefined, { threadId, comments }: RecordDisprovedThread) => [new ThreadDisproved({ threadId, comments })],
	RecordResolvedThreads: (_review: ReviewSlice | undefined, { run, threads }: RecordResolvedThreads) => [new ReviewThreadsResolved({ run, threads })],
	SetReviewSubscription: (_review: ReviewSlice | undefined, { payer }: SetReviewSubscription) => [new ReviewSubscriptionSet({ payer })],
};

/** The slice after one of its events. */
export function evolveReview(
	before: ReviewSlice | undefined,
	event: ReviewRequested | ReviewFinished | ReviewLevelSet | ReviewAnswered | NewestReviewSet | ThreadDisproved | ReviewThreadsResolved | ReviewSubscriptionSet,
): ReviewSlice {
	const review = before ?? EMPTY_REVIEW;
	switch (event._tag) {
		case "ReviewRequested":
			return {
				...review,
				series: { ...review.series, [event.name]: { count: event.count, latest: event.run } },
				running: [...review.running.filter((run) => run !== event.run), event.run],
			};
		case "ReviewFinished":
			return { ...review, running: review.running.filter((run) => run !== event.run) };
		case "ReviewLevelSet":
			return { ...review, checks: { ...review.checks, [event.externalId]: { ...review.checks[event.externalId], level: event.level } } };
		case "ReviewAnswered":
			return {
				...review,
				checks: { ...review.checks, [event.externalId]: { ...review.checks[event.externalId], answeredAt: event.at } },
				last: event.last ?? review.last,
			};
		case "NewestReviewSet":
			return { ...review, newest: { ...review.newest, [event.headSha]: event.run } };
		case "ThreadDisproved":
			return { ...review, disproved: { ...review.disproved, [event.threadId]: event.comments } };
		case "ReviewThreadsResolved": {
			const kept = review.resolved[event.run] ?? [];
			return { ...review, resolved: { ...review.resolved, [event.run]: [...kept, ...event.threads.filter((t) => !kept.includes(t))] } };
		}
		case "ReviewSubscriptionSet":
			return { ...review, subscription: event.payer };
	}
}

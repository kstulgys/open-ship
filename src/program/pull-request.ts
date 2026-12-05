// The pull request aggregate: the facts of the Reviews of one pull request (the review slice of `review-slice.ts`), such
// as the last Review and the Review subscription, and the webhook deliveries that started a Review Run. Its id is the
// Instance id, a slash and `owner/repo#number`, so two Instances on one Instance stack never share one.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { type InstanceId, objectKey } from "./instance-id.ts";
import { decideRequestReview, evolveReview, REVIEW_COMMANDS, reviewDecide, type ReviewRequested, ReviewSlice } from "./review-slice.ts";

/** The id of a pull request aggregate: `<Instance id>/<owner>/<repo>#<number>`. */
export const PullRequestId = Schema.String;

/**
 * The id of the pull request aggregate that a Run name or an agent session key belongs to. Each one starts with
 * `owner/repo#number`, as `owner/repo#12/review/<sha>` does. `undefined` for a key that names no pull request.
 */
export function pullRequestOf(instance: InstanceId, key: string): string | undefined {
	const match = /^([^/#\s]+\/[^/#\s]+#\d+)(?:\/|$)/.exec(key);
	return match ? objectKey(instance, match[1]!) : undefined;
}

/**
 * The aggregate that a Run name or a record key belongs to: its pull request, or the Repo for a Run that no one pull
 * request owns, such as a Policy change Run (`owner/repo/policy-change/...`). A Repo has an aggregate of the same kind,
 * with the id `<Instance id>/<owner>/<repo>`. The Merge queue stamps are on the `Repo` aggregate (`repo.ts`).
 */
export function runOwnerOf(instance: InstanceId, key: string): string | undefined {
	const pullRequest = pullRequestOf(instance, key);
	if (pullRequest !== undefined) return pullRequest;
	const match = /^([^/#\s]+\/[^/#\s]+)\//.exec(key);
	return match ? objectKey(instance, match[1]!) : undefined;
}

export const PullRequestState = Schema.Struct({
	/** The request IDs (webhook deliveries) that started a Review Run in the last `REQUEST_RETENTION_MS`. */
	requests: Schema.Array(Schema.String),
	/** When each request ID in `requests` started its Run, in epoch milliseconds on the Instance clock. */
	requestTimes: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
	/** The facts of the Reviews of the pull request (`review-slice.ts`). */
	review: Schema.optional(ReviewSlice),
});
export type PullRequestState = typeof PullRequestState.Type;

export const INITIAL_STATE: PullRequestState = { requests: [] };

/**
 * How long a request ID blocks a second start: 30 days, longer than GitHub keeps a webhook delivery that it can send
 * again. After that, the same delivery ID is a new request.
 */
export const REQUEST_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Whether the request ID started a Run before, inside the retention window that ends at `at` (no time: at any time). */
export function handledBefore(handled: readonly string[], times: Readonly<Record<string, number>> | undefined, requestId: string, at: number | undefined): boolean {
	if (!handled.includes(requestId)) return false;
	const time = times?.[requestId];
	return time === undefined || at === undefined || at - time < REQUEST_RETENTION_MS;
}

/** The request IDs and their times, without the ones that are older than the retention window that ends at `at`. */
export function keepRecent(handled: readonly string[], times: Readonly<Record<string, number>> | undefined, at: number | undefined) {
	if (at === undefined || times === undefined) return { handled, times };
	const kept = handled.filter((id) => times[id] === undefined || at - times[id]! < REQUEST_RETENTION_MS);
	return { handled: kept, times: Object.fromEntries(Object.entries(times).filter(([id]) => kept.includes(id))) };
}

export class PullRequest extends Domain.Aggregate("PullRequest", {
	id: PullRequestId,
	state: PullRequestState,
	initial: INITIAL_STATE,
	commands: [...REVIEW_COMMANDS],
	keyOf: (command) => command.pullRequest,
	decide: {
		RequestReview: (state, command) => decideRequestReview(state.review, handledBefore(state.requests, state.requestTimes, command.requestId, command.at ?? undefined), command),
		FinishReview: (state, command) => reviewDecide.FinishReview(state.review, command),
		SetReviewLevel: (state, command) => reviewDecide.SetReviewLevel(state.review, command),
		RecordReviewAnswer: (state, command) => reviewDecide.RecordReviewAnswer(state.review, command),
		SetNewestReview: (state, command) => reviewDecide.SetNewestReview(state.review, command),
		RecordDisprovedThread: (state, command) => reviewDecide.RecordDisprovedThread(state.review, command),
		RecordResolvedThreads: (state, command) => reviewDecide.RecordResolvedThreads(state.review, command),
		SetReviewSubscription: (state, command) => reviewDecide.SetReviewSubscription(state.review, command),
	},
	evolve: {
		ReviewRequested: (state, event) => {
			const recent = keepRecent(state.requests.filter((id) => id !== event.requestId), state.requestTimes, event.at ?? undefined);
			return {
				...state,
				requests: [...recent.handled, event.requestId],
				...(event.at !== null && { requestTimes: { ...recent.times, [event.requestId]: event.at } }),
				review: evolveReview(state.review, event),
			};
		},
		ReviewFinished: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ReviewLevelSet: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ReviewAnswered: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		NewestReviewSet: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ThreadDisproved: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ReviewThreadsResolved: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
		ReviewSubscriptionSet: (state, event) => ({ ...state, review: evolveReview(state.review, event) }),
	},
	reply: {
		RequestReview: (_state, events) => ({ run: events.find((e): e is ReviewRequested => e._tag === "ReviewRequested")?.run ?? "" }),
	},
}) {}

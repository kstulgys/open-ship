// The Spend of one month (UTC) of one Instance: its Spend entries and its completed Reviews. Each month is an aggregate
// of its own, so that no object grows with the years. Its id is the Instance id, `spend/` and the month.
//
// One Rivet object keeps its state in one row of its SQLite database. RivetKit 3.1.2 writes each SQLite transaction in
// one commit of at most 32,768 pages of 4 KiB, 128 MiB. A busy month (2,000 Reviews and 500 Steward rounds) takes
// about 7 MB as JSON. One object for every month would reach the limit in less than two years.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { keepFirst, rowKey } from "../spend/spend-book.ts";
import { ReviewRowSchema, SpendRowSchema } from "./instance-aggregate.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";

/** The id of the Spend month aggregate of `month` (`YYYY-MM`) of an Instance. */
export function spendMonthId(instance: InstanceId, month: string): string {
	return objectKey(instance, `spend/${month}`);
}

export const SpendMonthState = Schema.Struct({
	/** The Spend entries of the month, by `rowKey`. Each row keeps the month of its first record. */
	spend: Schema.Record(Schema.String, SpendRowSchema),
	/** The Reviews that completed in the month, oldest first. */
	reviews: Schema.Array(ReviewRowSchema),
});
export type SpendMonthState = typeof SpendMonthState.Type;

export const INITIAL_SPEND_MONTH: SpendMonthState = { spend: {}, reviews: [] };

export class MonthSpendRecorded extends Domain.Event("MonthSpendRecorded", { row: SpendRowSchema }) {}
export class MonthReviewRecorded extends Domain.Event("MonthReviewRecorded", { review: ReviewRowSchema }) {}

/**
 * Record the Spend of one conversation on one model in the month of its first record. The row replaces the row of the
 * same key, provider and model, and keeps the month and the account of that row, so a step that runs again counts
 * nothing twice.
 */
export class RecordMonthSpend extends Domain.Command("RecordMonthSpend", {
	input: { spendMonth: Schema.String, row: SpendRowSchema },
	events: [MonthSpendRecorded],
}) {}

/** Record a completed Review in its month. Recording the same Run again changes nothing. */
export class RecordMonthReview extends Domain.Command("RecordMonthReview", {
	input: { spendMonth: Schema.String, review: ReviewRowSchema },
	events: [MonthReviewRecorded],
}) {}

export class SpendMonth extends Domain.Aggregate("SpendMonth", {
	id: Schema.String,
	state: SpendMonthState,
	initial: INITIAL_SPEND_MONTH,
	commands: [RecordMonthSpend, RecordMonthReview],
	keyOf: (command) => command.spendMonth,
	decide: {
		RecordMonthSpend: (state, { row }) => {
			const before = state.spend[rowKey(row)];
			return [new MonthSpendRecorded({ row: before ? keepFirst(before, row) : row })];
		},
		RecordMonthReview: (state, { review }) => (state.reviews.some((r) => r.run === review.run) ? [] : [new MonthReviewRecorded({ review })]),
	},
	evolve: {
		MonthSpendRecorded: (state, { row }) => ({ ...state, spend: { ...state.spend, [rowKey(row)]: row } }),
		MonthReviewRecorded: (state, { review }) => ({ ...state, reviews: [...state.reviews, review] }),
	},
}) {}

/**
 * The key of a pull request in the index of Spend months of the Instance aggregate: `owner/repo#n`, in lower case, or
 * `owner/repo` for Spend or a Review of no known pull request.
 */
export function spendIndexKey(repo: string, pullRequest: number | null): string {
	return pullRequest === null ? repo.toLowerCase() : `${repo.toLowerCase()}#${pullRequest}`;
}

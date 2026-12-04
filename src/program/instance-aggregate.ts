// The Instance aggregate: what one Instance keeps for itself, apart from its pull requests. It holds the Spend entries
// and the completed Reviews that the Spend limits read, the sealed Personal sign-ins of the Members, the device ID of the
// Instance, and the list of aggregates that Runs started on, which the dashboard reads. Its id is the
// Instance id and `/instance`, so two Instances on one Instance stack never share one.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { type SpendRow, rowKey } from "../spend/spend-book.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";

/** The id of the Instance aggregate of an Instance. */
export function instanceAggregateId(instance: InstanceId): string {
	return objectKey(instance, "instance");
}

const SpendRowSchema = Schema.Struct({
	key: Schema.String,
	provider: Schema.String,
	model: Schema.String,
	run: Schema.String,
	agent: Schema.String,
	repo: Schema.String,
	pullRequest: Schema.NullOr(Schema.Number),
	month: Schema.String,
	input: Schema.Number,
	output: Schema.Number,
	cacheRead: Schema.Number,
	cacheWrite: Schema.Number,
	totalTokens: Schema.Number,
	cost: Schema.NullOr(Schema.Number),
	payer: Schema.NullOr(Schema.String),
});

const ReviewRowSchema = Schema.Struct({ run: Schema.String, repo: Schema.String, level: Schema.String });

/** A sign-in sealed with the sign-in key, as `Sealer` writes it. */
const SealedSchema = Schema.Struct({
	version: Schema.Literals([1]),
	salt: Schema.String,
	iv: Schema.String,
	tag: Schema.String,
	data: Schema.String,
});

const SignInRecordSchema = Schema.Struct({
	/** How many writes the record had. A write names the revision it read, so a later write cannot undo an earlier one. */
	revision: Schema.Number,
	/** Absent: the Member has no sign-in. */
	sealed: Schema.optional(SealedSchema),
});

export const InstanceState = Schema.Struct({
	/** The Spend entries, by `rowKey`. */
	spend: Schema.Record(Schema.String, SpendRowSchema),
	/** The completed Reviews, oldest first. */
	reviews: Schema.Array(ReviewRowSchema),
	/** The Personal sign-ins, by lower-case login. */
	signIns: Schema.Record(Schema.String, SignInRecordSchema),
	/** The aggregates that Runs started on (pull requests and Repos), in the order of their first Run. */
	runOwners: Schema.optional(Schema.Array(Schema.String)),
	/** The stable ID that some sign-in flows send for the Instance, made at the first sign-in. */
	deviceId: Schema.optional(Schema.String),
});
export type InstanceState = typeof InstanceState.Type;

export const INITIAL_INSTANCE_STATE: InstanceState = { spend: {}, reviews: [], signIns: {} };

export class SpendRecorded extends Domain.Event("SpendRecorded", { row: SpendRowSchema }) {}
export class ReviewRecorded extends Domain.Event("ReviewRecorded", { review: ReviewRowSchema }) {}
export class RunOwnerTracked extends Domain.Event("RunOwnerTracked", { owner: Schema.String }) {}
export class DeviceIdSet extends Domain.Event("DeviceIdSet", { deviceId: Schema.String }) {}
export class SignInWritten extends Domain.Event("SignInWritten", {
	login: Schema.String,
	revision: Schema.Number,
	sealed: Schema.optional(SealedSchema),
}) {}

/** Another write of the sign-in came first: the writer reads it again. */
export class StaleSignIn extends Domain.Rejection("StaleSignIn") {}

/**
 * Record the Spend of one conversation on one model. The row replaces the row of the same key, provider and model, and
 * keeps the month and the account of its first record, so a step that runs again counts nothing twice.
 */
export class RecordSpend extends Domain.Command("RecordSpend", {
	input: { instance: Schema.String, row: SpendRowSchema },
	events: [SpendRecorded],
}) {}

/** Record a completed Review. Recording the same Run again changes nothing. */
export class RecordReview extends Domain.Command("RecordReview", {
	input: { instance: Schema.String, review: ReviewRowSchema },
	events: [ReviewRecorded],
}) {}

/** Write the sealed sign-in of a Member (none: delete it), if no other write came after `revision`. */
export class WriteSignIn extends Domain.Command("WriteSignIn", {
	input: { instance: Schema.String, login: Schema.String, revision: Schema.Number, sealed: Schema.optional(SealedSchema) },
	events: [SignInWritten],
	rejects: [StaleSignIn],
}) {}

/** Note an aggregate that a Run starts on, so the dashboard lists its Runs. Noting it again changes nothing. */
export class TrackRunOwner extends Domain.Command("TrackRunOwner", {
	input: { instance: Schema.String, owner: Schema.String },
	events: [RunOwnerTracked],
}) {}

/** Keep `candidate` as the device ID of the Instance unless it has one; reply with the device ID that it keeps. */
export class ClaimDeviceId extends Domain.Command("ClaimDeviceId", {
	input: { instance: Schema.String, candidate: Schema.String },
	events: [DeviceIdSet],
	reply: { deviceId: Schema.String },
}) {}

export class InstanceAggregate extends Domain.Aggregate("Instance", {
	id: Schema.String,
	state: InstanceState,
	initial: INITIAL_INSTANCE_STATE,
	commands: [RecordSpend, RecordReview, WriteSignIn, TrackRunOwner, ClaimDeviceId],
	keyOf: (command) => command.instance,
	decide: {
		RecordSpend: (state, { row }) => {
			const before = state.spend[rowKey(row)];
			return [new SpendRecorded({ row: before ? keepFirst(before, row) : row })];
		},
		RecordReview: (state, { review }) => (state.reviews.some((r) => r.run === review.run) ? [] : [new ReviewRecorded({ review })]),
		WriteSignIn: (state, { login, revision, sealed }) =>
			(state.signIns[login]?.revision ?? 0) === revision
				? [new SignInWritten({ login, revision: revision + 1, ...(sealed !== undefined && { sealed }) })]
				: new StaleSignIn(),
		TrackRunOwner: (state, { owner }) => ((state.runOwners ?? []).includes(owner) ? [] : [new RunOwnerTracked({ owner })]),
		ClaimDeviceId: (state, { candidate }) => (state.deviceId === undefined ? [new DeviceIdSet({ deviceId: candidate })] : []),
	},
	evolve: {
		SpendRecorded: (state, { row }) => ({ ...state, spend: { ...state.spend, [rowKey(row)]: row } }),
		ReviewRecorded: (state, { review }) => ({ ...state, reviews: [...state.reviews, review] }),
		SignInWritten: (state, { login, revision, sealed }) => ({
			...state,
			signIns: { ...state.signIns, [login]: { revision, ...(sealed !== undefined && { sealed }) } },
		}),
		RunOwnerTracked: (state, { owner }) => ({ ...state, runOwners: [...(state.runOwners ?? []), owner] }),
		DeviceIdSet: (state, { deviceId }) => ({ ...state, deviceId }),
	},
	reply: {
		ClaimDeviceId: (state, events) => ({
			deviceId: events.find((e): e is DeviceIdSet => e._tag === "DeviceIdSet")?.deviceId ?? state.deviceId ?? "",
		}),
	},
}) {}

/** A row that replaces `before`: the tokens, the cost and the payer of `next`, with the month and account of `before`. */
function keepFirst(before: SpendRow, next: SpendRow): SpendRow {
	const { input, output, cacheRead, cacheWrite, totalTokens, cost, payer } = next;
	return { ...before, input, output, cacheRead, cacheWrite, totalTokens, cost, payer };
}


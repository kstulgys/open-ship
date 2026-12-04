// The Instance aggregate: what one Instance keeps for itself, apart from its pull requests. It holds the Spend entries
// and the completed Reviews that the Spend limits read, the sealed Personal sign-ins of the Members, the device ID of the
// Instance, the signing key of the dashboard sessions, and the list of aggregates that Runs started on, which the
// dashboard reads. It also holds the GitHub App that the setup page created and the Subscription sign-ins that
// `open-ship login` stored, each sealed with the sign-in key, so that every node of the Instance stack reads them. Its id
// is the Instance id and `/instance`, so two Instances on one Instance stack never share one.
//
// The Spend and the Reviews of a month stay for `SPEND_MONTHS_KEPT` months after it, and then go: a record of a new
// month removes the rows of the months before that window.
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

/** `month`: the month (UTC) of the Review. A Review recorded before Open Ship kept its month has none, and stays. */
const ReviewRowSchema = Schema.Struct({ run: Schema.String, repo: Schema.String, level: Schema.String, month: Schema.optional(Schema.String) });

/** How many months before the current month keep their Spend and Reviews, as the dashboard shows a year back. */
export const SPEND_MONTHS_KEPT = 12;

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

/**
 * The GitHub App that the setup page created. The private key, the webhook secret and the OAuth client secret are
 * sealed with the sign-in key; the app ID, the slug, the client ID and the page of the app are not secret.
 */
const GitHubAppSchema = Schema.Struct({
	appId: Schema.Number,
	slug: Schema.optional(Schema.String),
	clientId: Schema.optional(Schema.String),
	htmlUrl: Schema.optional(Schema.String),
	sealed: SealedSchema,
});
export type StoredGitHubAppRecord = typeof GitHubAppSchema.Type;

export const InstanceState = Schema.Struct({
	/** The Spend entries, by `rowKey`. */
	spend: Schema.Record(Schema.String, SpendRowSchema),
	/** The completed Reviews, oldest first. */
	reviews: Schema.Array(ReviewRowSchema),
	/** The Personal sign-ins, by lower-case login. */
	signIns: Schema.Record(Schema.String, SignInRecordSchema),
	/** The aggregates that Runs started on (pull requests and Repos), in the order of their first Run. Not read since the `RunList` view. */
	runOwners: Schema.optional(Schema.Array(Schema.String)),
	/** The stable ID that some sign-in flows send for the Instance, made at the first sign-in. */
	deviceId: Schema.optional(Schema.String),
	/** The key, as hex, that signs the dashboard session cookies, made at the first start of the dashboard. */
	sessionKey: Schema.optional(Schema.String),
	/** The GitHub App that the setup page created; absent when the Instance config gives the app, or setup has not run. */
	githubApp: Schema.optional(GitHubAppSchema),
	/** The Subscription sign-ins by provider ID, sealed together, as `open-ship login` and each refresh write them. */
	subscriptionSignIns: Schema.optional(SignInRecordSchema),
});
export type InstanceState = typeof InstanceState.Type;

export const INITIAL_INSTANCE_STATE: InstanceState = { spend: {}, reviews: [], signIns: {} };

export class SpendRecorded extends Domain.Event("SpendRecorded", { row: SpendRowSchema }) {}
export class ReviewRecorded extends Domain.Event("ReviewRecorded", { review: ReviewRowSchema }) {}
export class RunOwnerTracked extends Domain.Event("RunOwnerTracked", { owner: Schema.String }) {}
export class DeviceIdSet extends Domain.Event("DeviceIdSet", { deviceId: Schema.String }) {}
export class SessionKeySet extends Domain.Event("SessionKeySet", { sessionKey: Schema.String }) {}
export class GitHubAppSet extends Domain.Event("GitHubAppSet", { app: GitHubAppSchema }) {}
export class SubscriptionSignInsWritten extends Domain.Event("SubscriptionSignInsWritten", {
	revision: Schema.Number,
	sealed: Schema.optional(SealedSchema),
}) {}
export class SignInWritten extends Domain.Event("SignInWritten", {
	login: Schema.String,
	revision: Schema.Number,
	sealed: Schema.optional(SealedSchema),
}) {}

/** Another write of the sign-in came first: the writer reads it again. */
export class StaleSignIn extends Domain.Rejection("StaleSignIn") {}

/** The Instance has a GitHub App from an earlier setup: a second setup does not replace it. */
export class GitHubAppExists extends Domain.Rejection("GitHubAppExists") {}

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

/** Keep the GitHub App that the setup page created, unless the Instance has one. */
export class SetGitHubApp extends Domain.Command("SetGitHubApp", {
	input: { instance: Schema.String, app: GitHubAppSchema },
	events: [GitHubAppSet],
	rejects: [GitHubAppExists],
}) {}

/** Write the sealed Subscription sign-ins (none: delete them), if no other write came after `revision`. */
export class WriteSubscriptionSignIns extends Domain.Command("WriteSubscriptionSignIns", {
	input: { instance: Schema.String, revision: Schema.Number, sealed: Schema.optional(SealedSchema) },
	events: [SubscriptionSignInsWritten],
	rejects: [StaleSignIn],
}) {}

/**
 * Note an aggregate that a Run starts on. Noting it again changes nothing. No code sends it since the `RunList` view
 * lists the Runs (ticket 20); it stays so that the events that a stack stored still decode.
 */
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

/** Keep `candidate` as the session key of the dashboard unless it has one; reply with the key that it keeps. */
export class ClaimSessionKey extends Domain.Command("ClaimSessionKey", {
	input: { instance: Schema.String, candidate: Schema.String },
	events: [SessionKeySet],
	reply: { sessionKey: Schema.String },
}) {}

export class InstanceAggregate extends Domain.Aggregate("Instance", {
	id: Schema.String,
	state: InstanceState,
	initial: INITIAL_INSTANCE_STATE,
	commands: [RecordSpend, RecordReview, WriteSignIn, TrackRunOwner, ClaimDeviceId, ClaimSessionKey, SetGitHubApp, WriteSubscriptionSignIns],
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
		ClaimSessionKey: (state, { candidate }) => (state.sessionKey === undefined ? [new SessionKeySet({ sessionKey: candidate })] : []),
		SetGitHubApp: (state, { app }) => (state.githubApp === undefined ? [new GitHubAppSet({ app })] : new GitHubAppExists()),
		WriteSubscriptionSignIns: (state, { revision, sealed }) =>
			(state.subscriptionSignIns?.revision ?? 0) === revision
				? [new SubscriptionSignInsWritten({ revision: revision + 1, ...(sealed !== undefined && { sealed }) })]
				: new StaleSignIn(),
	},
	evolve: {
		SpendRecorded: (state, { row }) => withoutOldMonths({ ...state, spend: { ...state.spend, [rowKey(row)]: row } }, row.month),
		ReviewRecorded: (state, { review }) => {
			const next = { ...state, reviews: [...state.reviews, review] };
			return review.month === undefined ? next : withoutOldMonths(next, review.month);
		},
		SignInWritten: (state, { login, revision, sealed }) => ({
			...state,
			signIns: { ...state.signIns, [login]: { revision, ...(sealed !== undefined && { sealed }) } },
		}),
		RunOwnerTracked: (state, { owner }) => ({ ...state, runOwners: [...(state.runOwners ?? []), owner] }),
		DeviceIdSet: (state, { deviceId }) => ({ ...state, deviceId }),
		SessionKeySet: (state, { sessionKey }) => ({ ...state, sessionKey }),
		GitHubAppSet: (state, { app }) => ({ ...state, githubApp: app }),
		SubscriptionSignInsWritten: (state, { revision, sealed }) => ({
			...state,
			subscriptionSignIns: { revision, ...(sealed !== undefined && { sealed }) },
		}),
	},
	reply: {
		ClaimDeviceId: (state, events) => ({
			deviceId: events.find((e): e is DeviceIdSet => e._tag === "DeviceIdSet")?.deviceId ?? state.deviceId ?? "",
		}),
		ClaimSessionKey: (state, events) => ({
			sessionKey: events.find((e): e is SessionKeySet => e._tag === "SessionKeySet")?.sessionKey ?? state.sessionKey ?? "",
		}),
	},
}) {}

/**
 * `state` without the Spend and the Reviews of the months before the window that ends at `month`: `month` and the
 * `SPEND_MONTHS_KEPT` months before it. An event of an older month removes nothing.
 */
function withoutOldMonths(state: InstanceState, month: string): InstanceState {
	const first = shiftMonth(month, -SPEND_MONTHS_KEPT);
	const spend = Object.entries(state.spend);
	const reviews = state.reviews.filter((review) => review.month === undefined || review.month >= first);
	if (!spend.some(([, row]) => row.month < first) && reviews.length === state.reviews.length) return state;
	return { ...state, spend: Object.fromEntries(spend.filter(([, row]) => row.month >= first)), reviews };
}

/** The month `months` before (negative) or after `month` (UTC, `YYYY-MM`). */
function shiftMonth(month: string, months: number): string {
	const date = new Date(`${month}-01T00:00:00Z`);
	date.setUTCMonth(date.getUTCMonth() + months);
	return date.toISOString().slice(0, 7);
}

/** A row that replaces `before`: the tokens, the cost and the payer of `next`, with the month and account of `before`. */
function keepFirst(before: SpendRow, next: SpendRow): SpendRow {
	const { input, output, cacheRead, cacheWrite, totalTokens, cost, payer } = next;
	return { ...before, input, output, cacheRead, cacheWrite, totalTokens, cost, payer };
}

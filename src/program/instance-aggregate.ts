// The Instance aggregate: what one Instance keeps for itself, apart from its pull requests. It holds the Spend entries
// and the completed Reviews that the Spend limits read, the sealed Personal sign-ins of the Members, the device ID of the
// Instance and the signing key of the dashboard sessions. It also holds the GitHub App that the setup page created and
// the Subscription sign-ins that `open-ship login` stored, each sealed with the sign-in key, so that every node of the
// Instance stack reads them. Its id is the Instance id and `/instance`, so two Instances on one Instance stack never
// share one.
//
// The Spend and the Reviews of every month stay, as the 0.3 Spend ledger kept them: what a team sees does not change.
// Each month keeps them in a Spend month aggregate of its own (spend-month.ts). The Instance aggregate keeps the index
// of those months for each pull request, and the Spend and Reviews that release 0.4.0 recorded here.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { keepFirst, rowKey } from "../spend/spend-book.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";

/** The id of the Instance aggregate of an Instance. */
export function instanceAggregateId(instance: InstanceId): string {
	return objectKey(instance, "instance");
}

export const SpendRowSchema = Schema.Struct({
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
export const ReviewRowSchema = Schema.Struct({ run: Schema.String, repo: Schema.String, level: Schema.String, month: Schema.optional(Schema.String) });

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

export const InstanceState = Schema.Struct({
	/** The Spend entries that release 0.4.0 recorded, by `rowKey`. Later Spend is in the Spend month aggregates. */
	spend: Schema.Record(Schema.String, SpendRowSchema),
	/** The completed Reviews that release 0.4.0 recorded, oldest first. */
	reviews: Schema.Array(ReviewRowSchema),
	/** The months that have Spend or a completed Review of each pull request, by `spendIndexKey`, oldest first. */
	spendMonths: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
	/** The Personal sign-ins, by lower-case login. */
	signIns: Schema.Record(Schema.String, SignInRecordSchema),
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
export class SpendMonthNoted extends Domain.Event("SpendMonthNoted", { pullRequest: Schema.String, month: Schema.String }) {}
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
 * Record the Spend of one conversation on one model, for a row that release 0.4.0 recorded here. The row replaces the
 * row of the same key, provider and model. It keeps the month and the account of its first record, so a step that runs
 * again counts nothing twice.
 */
export class RecordSpend extends Domain.Command("RecordSpend", {
	input: { instance: Schema.String, row: SpendRowSchema },
	events: [SpendRecorded],
}) {}

/**
 * Note that a pull request (`spendIndexKey`) has Spend or a completed Review in `month`. Noting a month again changes
 * nothing.
 */
export class NoteSpendMonth extends Domain.Command("NoteSpendMonth", {
	input: { instance: Schema.String, pullRequest: Schema.String, month: Schema.String },
	events: [SpendMonthNoted],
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
	commands: [RecordSpend, RecordReview, NoteSpendMonth, WriteSignIn, ClaimDeviceId, ClaimSessionKey, SetGitHubApp, WriteSubscriptionSignIns],
	keyOf: (command) => command.instance,
	decide: {
		RecordSpend: (state, { row }) => {
			const before = state.spend[rowKey(row)];
			return [new SpendRecorded({ row: before ? keepFirst(before, row) : row })];
		},
		RecordReview: (state, { review }) => (state.reviews.some((r) => r.run === review.run) ? [] : [new ReviewRecorded({ review })]),
		NoteSpendMonth: (state, { pullRequest, month }) =>
			state.spendMonths?.[pullRequest]?.includes(month) ? [] : [new SpendMonthNoted({ pullRequest, month })],
		WriteSignIn: (state, { login, revision, sealed }) =>
			(state.signIns[login]?.revision ?? 0) === revision
				? [new SignInWritten({ login, revision: revision + 1, ...(sealed !== undefined && { sealed }) })]
				: new StaleSignIn(),
		ClaimDeviceId: (state, { candidate }) => (state.deviceId === undefined ? [new DeviceIdSet({ deviceId: candidate })] : []),
		ClaimSessionKey: (state, { candidate }) => (state.sessionKey === undefined ? [new SessionKeySet({ sessionKey: candidate })] : []),
		SetGitHubApp: (state, { app }) => (state.githubApp === undefined ? [new GitHubAppSet({ app })] : new GitHubAppExists()),
		WriteSubscriptionSignIns: (state, { revision, sealed }) =>
			(state.subscriptionSignIns?.revision ?? 0) === revision
				? [new SubscriptionSignInsWritten({ revision: revision + 1, ...(sealed !== undefined && { sealed }) })]
				: new StaleSignIn(),
	},
	evolve: {
		SpendRecorded: (state, { row }) => ({ ...state, spend: { ...state.spend, [rowKey(row)]: row } }),
		ReviewRecorded: (state, { review }) => ({ ...state, reviews: [...state.reviews, review] }),
		SpendMonthNoted: (state, { pullRequest, month }) => ({
			...state,
			spendMonths: { ...state.spendMonths, [pullRequest]: [...(state.spendMonths?.[pullRequest] ?? []), month] },
		}),
		SignInWritten: (state, { login, revision, sealed }) => ({
			...state,
			signIns: { ...state.signIns, [login]: { revision, ...(sealed !== undefined && { sealed }) } },
		}),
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

// The Repo aggregate: the Runs that belong to a Repo, not to one pull request run. It holds the Repo config check of each
// head commit that changes the Repo config, the Merge queue stamp of each merge group delivery, and the Policy change Run
// of each push that changes the Policy. Its id is the
// Instance id, a slash and `owner/repo`, so two Instances on one Instance stack never share one. The policies and the
// saga that carry out these Runs are in `repo-runs.ts`; the Policy change Run is in `src/approvals/approvals-sagas.ts`.
import * as Domain from "@alchemy.run/domain";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type { RepoRef } from "../forge/forge.ts";
import { type InstanceId, objectKey } from "./instance-id.ts";

/** The id of a Repo aggregate: `<Instance id>/<owner>/<repo>`. */
export const RepoId = Schema.String;

export function repoId(instance: InstanceId, repo: RepoRef): string {
	return objectKey(instance, `${repo.owner}/${repo.name}`);
}

/** How a Run of the Repo ended. `failed`: a Forge error stopped it before it finished. */
export const RepoRunOutcome = Schema.Literals(["done", "failed"]);
export type RepoRunOutcome = typeof RepoRunOutcome.Type;

/** One Run of the Repo. Times are epoch milliseconds on the clock of the platform. */
const RepoRun = Schema.Struct({
	status: Schema.Literals(["running", "done", "failed"]),
	headSha: Schema.String,
	/** The pull request that a Repo config check comments on. */
	pullRequest: Schema.optional(Schema.Number),
	startedAt: Schema.Number,
	endedAt: Schema.optional(Schema.Number),
});

export const RepoState = Schema.Struct({
	/** The Repo config checks, by Run name (`owner/repo#n/repo-config-check/<sha>`). */
	configChecks: Schema.Record(Schema.String, RepoRun),
	/** The Merge queue stamps, by Run name (`owner/repo/merge-queue/<sha>/<delivery>`). */
	stamps: Schema.Record(Schema.String, RepoRun),
	/** The Policy change Runs, by Run name (`owner/repo/policy-change/<delivery>`). */
	policyChanges: Schema.Record(
		Schema.String,
		Schema.Struct({ status: Schema.Literals(["running", "done"]), startedAt: Schema.Number, endedAt: Schema.optional(Schema.Number) }),
	),
});
export type RepoState = typeof RepoState.Type;

export class ConfigCheckRequested extends Domain.Event("ConfigCheckRequested", {
	run: Schema.String,
	pullRequest: Schema.Number,
	headSha: Schema.String,
	at: Schema.Number,
}) {}

export class ConfigCheckEnded extends Domain.Event("ConfigCheckEnded", { run: Schema.String, outcome: RepoRunOutcome, at: Schema.Number }) {}

export class StampRequested extends Domain.Event("StampRequested", {
	run: Schema.String,
	headSha: Schema.String,
	headRef: Schema.String,
	baseRef: Schema.String,
	at: Schema.Number,
}) {}

export class StampEnded extends Domain.Event("StampEnded", { run: Schema.String, outcome: RepoRunOutcome, at: Schema.Number }) {}

/**
 * Check the Repo config that a pull request changes, at its head commit. A Run of this name that exists (a
 * redelivered event, or a second event for the same head commit) records nothing.
 */
export class RequestConfigCheck extends Domain.Command("RequestConfigCheck", {
	input: { repo: RepoId, run: Schema.String, pullRequest: Schema.Number, headSha: Schema.String },
	events: [ConfigCheckRequested],
}) {}

/** The Repo config check ended. For a check that does not run, it records nothing. */
export class EndConfigCheck extends Domain.Command("EndConfigCheck", {
	input: { repo: RepoId, run: Schema.String, outcome: RepoRunOutcome },
	events: [ConfigCheckEnded],
}) {}

/** Post the Merge queue stamp on a merge group commit. A Run of this name that exists (a redelivered event) records nothing. */
export class RequestStamp extends Domain.Command("RequestStamp", {
	input: { repo: RepoId, run: Schema.String, headSha: Schema.String, headRef: Schema.String, baseRef: Schema.String },
	events: [StampRequested],
}) {}

/** The Merge queue stamp ended. For a stamp that does not run, it records nothing. */
export class EndStamp extends Domain.Command("EndStamp", {
	input: { repo: RepoId, run: Schema.String, outcome: RepoRunOutcome },
	events: [StampEnded],
}) {}

export class PolicyChangeStarted extends Domain.Event("PolicyChangeStarted", { run: Schema.String, at: Schema.Number }) {}

export class PolicyChangeEnded extends Domain.Event("PolicyChangeEnded", { run: Schema.String, at: Schema.Number }) {}

/**
 * Start a Policy change Run: a push to the default branch changed the Policy. A Run of this name that exists (a
 * redelivered push) records nothing.
 */
export class StartPolicyChange extends Domain.Command("StartPolicyChange", {
	input: { repo: RepoId, run: Schema.String },
	events: [PolicyChangeStarted],
}) {}

/** The Policy change Run ended. For a Run that does not run, it records nothing. */
export class EndPolicyChange extends Domain.Command("EndPolicyChange", {
	input: { repo: RepoId, run: Schema.String },
	events: [PolicyChangeEnded],
}) {}

const millis = (now: DateTime.Utc) => DateTime.toEpochMillis(now);

export class Repo extends Domain.Aggregate("Repo", {
	id: RepoId,
	state: RepoState,
	initial: { configChecks: {}, stamps: {}, policyChanges: {} },
	commands: [RequestConfigCheck, EndConfigCheck, RequestStamp, EndStamp, StartPolicyChange, EndPolicyChange],
	keyOf: (command) => command.repo,
	decide: {
		RequestConfigCheck: (state, { run, pullRequest, headSha }, { now }) =>
			state.configChecks[run] === undefined ? [new ConfigCheckRequested({ run, pullRequest, headSha, at: millis(now) })] : [],
		EndConfigCheck: (state, { run, outcome }, { now }) =>
			state.configChecks[run]?.status === "running" ? [new ConfigCheckEnded({ run, outcome, at: millis(now) })] : [],
		RequestStamp: (state, { run, headSha, headRef, baseRef }, { now }) =>
			state.stamps[run] === undefined ? [new StampRequested({ run, headSha, headRef, baseRef, at: millis(now) })] : [],
		EndStamp: (state, { run, outcome }, { now }) => (state.stamps[run]?.status === "running" ? [new StampEnded({ run, outcome, at: millis(now) })] : []),
		StartPolicyChange: (state, { run }, { now }) =>
			state.policyChanges[run] === undefined ? [new PolicyChangeStarted({ run, at: millis(now) })] : [],
		EndPolicyChange: (state, { run }, { now }) =>
			state.policyChanges[run]?.status === "running" ? [new PolicyChangeEnded({ run, at: millis(now) })] : [],
	},
	evolve: {
		ConfigCheckRequested: (state, { run, pullRequest, headSha, at }) => ({
			...state,
			configChecks: { ...state.configChecks, [run]: { status: "running" as const, headSha, pullRequest, startedAt: at } },
		}),
		ConfigCheckEnded: (state, { run, outcome, at }) => {
			const found = state.configChecks[run];
			return found === undefined ? state : { ...state, configChecks: { ...state.configChecks, [run]: { ...found, status: outcome, endedAt: at } } };
		},
		StampRequested: (state, { run, headSha, at }) => ({
			...state,
			stamps: { ...state.stamps, [run]: { status: "running" as const, headSha, startedAt: at } },
		}),
		StampEnded: (state, { run, outcome, at }) => {
			const found = state.stamps[run];
			return found === undefined ? state : { ...state, stamps: { ...state.stamps, [run]: { ...found, status: outcome, endedAt: at } } };
		},
		PolicyChangeStarted: (state, { run, at }) => ({
			...state,
			policyChanges: { ...state.policyChanges, [run]: { status: "running" as const, startedAt: at } },
		}),
		PolicyChangeEnded: (state, { run, at }) => {
			const found = state.policyChanges[run];
			return found === undefined ? state : { ...state, policyChanges: { ...state.policyChanges, [run]: { ...found, status: "done" as const, endedAt: at } } };
		},
	},
}) {}

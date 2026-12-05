// The Run list: one row for each Run of an Instance, for the dashboard. It folds the events of the aggregates that hold
// Runs into one view per Instance, so the dashboard reads one key and not every aggregate. Each Run kind feeds it from
// the events of its own aggregate: the Repo aggregate feeds the Repo config checks, the Merge queue stamps and the
// Policy change Runs; the ApprovalsQueue the Approvals evaluations; the ClassifierRun, ReviewRun and StewardSession
// aggregates their Runs. A new Run kind adds its aggregate to `from`, its events to `keyOf` and `evolve`, and bumps
// `version`.
import * as Domain from "@alchemy.run/domain";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { ApprovalsQueue } from "../approvals/approvals-state.ts";
import { ClassifierRun } from "../approvals/classifier-run.ts";
import { pullRequestOfKey } from "../approvals/records.ts";
import { instanceOfKey } from "./instance-id.ts";
import { Repo } from "./repo.ts";
import { StewardSession } from "./steward-session.ts";
import { ReviewRun } from "./review-run.ts";
import { RunKind } from "../runs/kinds.ts";

/** The status of a Run as the dashboard shows it (`RunStatus` of `src/runs/views.ts`). */
const RunListStatus = Schema.Literals(["running", "waiting", "completed", "stopped", "failed"]);

/**
 * One Run. `kind`: the Run kind, as the dashboard and its URLs name it (`openship.review`). `owner`: the aggregate
 * that holds the Run. A Run names its account in `repo`, `pullRequest`, `headSha` and `agent`.
 */
export const RunRow = Schema.Struct({
	kind: Schema.String,
	owner: Schema.String,
	status: RunListStatus,
	input: Schema.optional(Schema.Unknown),
	paidBy: Schema.optional(Schema.Unknown),
	repo: Schema.optional(Schema.String),
	pullRequest: Schema.optional(Schema.Number),
	headSha: Schema.optional(Schema.String),
	agent: Schema.optional(Schema.String),
	startedAt: Schema.optional(Schema.Number),
	endedAt: Schema.optional(Schema.Number),
});
export type RunRow = typeof RunRow.Type;

export const RunListState = Schema.Struct({ runs: Schema.Record(Schema.String, RunRow) });
export type RunListState = typeof RunListState.Type;

/** The Instance of an aggregate id; `undefined` skips an event of an aggregate that belongs to no Instance. */
const instanceOf = ({ source }: { readonly source: { readonly id: string } }) => instanceOfKey(source.id);

/** The row of `run` with `change`; a row that the view does not have stays out. */
function changed(state: RunListState, run: string, change: Partial<RunRow>): RunListState {
	const row = state.runs[run];
	return row === undefined ? state : { runs: { ...state.runs, [run]: { ...row, ...change } } };
}

/** The name of the Run that the aggregate `id` holds: the id without its Instance. */
function runOfId(id: string): string {
	const instance = instanceOfKey(id);
	return instance === undefined ? id : id.slice(instance.length + 1);
}

/** The `repo` and `pullRequest` of a row, from a key `owner/repo#n`; none for another text. */
export function pullRequestFields(key: string): Pick<RunRow, "repo" | "pullRequest"> {
	const ref = pullRequestOfKey(key);
	return ref ? { repo: `${ref.repo.owner}/${ref.repo.name}`, pullRequest: ref.number } : {};
}

/** The `owner/repo` of a Repo aggregate id. */
const repoOf = (id: string) => id.slice((instanceOfKey(id)?.length ?? -1) + 1);

/** The status of a Run that ended with `outcome`: `done` shows as completed, `failed` and `stopped` as they are. */
export function endedStatus<O extends "done" | "failed" | "stopped">(outcome: O): "completed" | Exclude<O, "done"> {
	return (outcome === "done" ? "completed" : outcome) as "completed" | Exclude<O, "done">;
}

/** A row of a Run of the Repo that starts. */
function repoRunRow(kind: string, source: { readonly id: string }, event: { readonly headSha: string; readonly at: number }, pullRequest?: number): RunRow {
	return {
		kind,
		owner: source.id,
		status: "running",
		repo: repoOf(source.id),
		...(pullRequest !== undefined && { pullRequest }),
		headSha: event.headSha,
		startedAt: event.at,
	};
}

/** The Runs of each Instance, keyed by the Instance id. */
export class RunList extends Domain.View("RunList", {
	version: 6,
	from: [Repo, StewardSession, ApprovalsQueue, ClassifierRun, ReviewRun],
	key: Schema.String,
	keyOf: {
		ConfigCheckRequested: instanceOf,
		ConfigCheckEnded: instanceOf,
		StampRequested: instanceOf,
		StampEnded: instanceOf,
		StewardSessionStarted: instanceOf,
		StewardStepRecorded: instanceOf,
		StewardSessionWoke: instanceOf,
		StewardSessionEnded: instanceOf,
		EvaluationBegan: instanceOf,
		ApprovalsEvaluated: instanceOf,
		PolicyChangeStarted: instanceOf,
		PolicyChangeEnded: instanceOf,
		ClassifierRunStarted: instanceOf,
		ClassifierResultRecorded: instanceOf,
		ReviewRunOpened: instanceOf,
		ReviewRunEnded: instanceOf,
	},
	state: RunListState,
	initial: { runs: {} },
	evolve: {
		ConfigCheckRequested: (state, event, { source }) => ({
			runs: { ...state.runs, [event.run]: repoRunRow(RunKind.repoConfigCheck, source, event, event.pullRequest) },
		}),
		ConfigCheckEnded: (state, event) => changed(state, event.run, { status: endedStatus(event.outcome), endedAt: event.at }),
		StampRequested: (state, event, { source }) => ({ runs: { ...state.runs, [event.run]: repoRunRow(RunKind.mergeQueueStamp, source, event) } }),
		StampEnded: (state, event) => changed(state, event.run, { status: endedStatus(event.outcome), endedAt: event.at }),
		// A Steward session: one Run for each session of a pull request.
		StewardSessionStarted: (state, event, { source }) => ({
			runs: {
				...state.runs,
				[event.run]: {
					kind: RunKind.steward,
					owner: source.id,
					status: "running" as const,
					input: event.input,
					paidBy: event.paidBy,
					repo: `${event.input.owner}/${event.input.repo}`,
					pullRequest: event.input.number,
					agent: "steward",
					startedAt: event.at,
				},
			},
		}),
		StewardStepRecorded: (state, event) =>
			changed(state, event.run, { status: event.status === "Watching" || event.status === "Paused" ? "waiting" : "running" }),
		StewardSessionWoke: (state, event) => changed(state, event.run, { status: "running" }),
		StewardSessionEnded: (state, event) =>
			changed(state, event.run, { status: endedStatus(event.outcome), endedAt: event.at }),
		// An Approvals evaluation (`owner/repo#n/approvals/<sha>/<request ID>`) on the queue of its pull request.
		EvaluationBegan: (state, { request }, { source, at }) => {
			return {
				runs: {
					...state.runs,
					[request.run]: {
						kind: RunKind.approvals,
						owner: source.id,
						status: "running" as const,
						...pullRequestFields(runOfId(source.id)),
						headSha: request.headSha,
						startedAt: DateTime.toEpochMillis(at),
					},
				},
			};
		},
		ApprovalsEvaluated: (state, { request, outcome }, { at }) =>
			changed(state, request.run, { status: endedStatus(outcome), endedAt: DateTime.toEpochMillis(at) }),
		PolicyChangeStarted: (state, event, { source }) => ({
			runs: {
				...state.runs,
				[event.run]: { kind: RunKind.policyChange, owner: source.id, status: "running" as const, repo: repoOf(source.id), startedAt: event.at },
			},
		}),
		PolicyChangeEnded: (state, event) => changed(state, event.run, { status: "completed", endedAt: event.at }),
		// A Classifier run, on its own aggregate. It spends on the Approvals Agent.
		ClassifierRunStarted: (state, event, { source }) => {
			return {
				runs: {
					...state.runs,
					[event.run]: {
						kind: RunKind.classifier,
						owner: source.id,
						status: "running" as const,
						paidBy: event.paidBy,
						...pullRequestFields(event.pullRequest),
						headSha: event.headSha,
						agent: "approvals",
						startedAt: event.at,
					},
				},
			};
		},
		ClassifierResultRecorded: (state, event, { source }) =>
			changed(state, runOfId(source.id), { status: endedStatus(event.outcome), endedAt: event.at }),
		ReviewRunOpened: (state, { run }, { source }) => ({
			runs: {
				...state.runs,
				[run.name]: {
					kind: RunKind.review,
					owner: source.id,
					status: "running" as const,
					paidBy: JSON.parse(run.paidBy),
					repo: run.repo,
					pullRequest: run.number,
					headSha: run.headSha,
					agent: "review",
					...(run.startedAt !== null && { startedAt: run.startedAt }),
				},
			},
		}),
		ReviewRunEnded: (state, event) =>
			changed(state, event.run, { status: endedStatus(event.outcome), ...(event.at !== null && { endedAt: event.at }) }),
	},
}) {}

// The Run list: one row for each Run of an Instance, for the dashboard. It folds the events of the aggregates that hold
// Runs into one view per Instance, so the dashboard reads one key and not every aggregate. The Runs of the step engine
// feed it from the pull request aggregate. A Run kind that moves to a saga feeds it from the events of its own aggregate:
// add that aggregate to `from`, add its events to `keyOf` and `evolve`, and bump `version`. The Repo aggregate feeds the
// Repo config checks and the Merge queue stamps. The ClassifierRun aggregate feeds the Classifier runs.
import * as Domain from "@alchemy.run/domain";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { ApprovalsQueue } from "../approvals/approvals-state.ts";
import { ClassifierRun } from "../approvals/classifier-run.ts";
import { instanceOfKey } from "./instance-id.ts";
import { PullRequest } from "./pull-request.ts";
import { Repo, type RepoRunOutcome } from "./repo.ts";
import { StewardSession } from "./steward-session.ts";
import { REVIEW_KIND, ReviewRun } from "./review-run.ts";

/** The status of a Run as the dashboard shows it (`RunStatus` of `src/runs/views.ts`). */
const RunListStatus = Schema.Literals(["running", "waiting", "completed", "stopped", "failed"]);

/**
 * One Run. `kind`: the Run kind, as the workflow name of the step engine (`openship.review`). `owner`: the aggregate
 * that holds the Run. A Run of the step engine keeps its `input`, and the dashboard reads its account from the
 * workflow. A saga Run names its account in `repo`, `pullRequest`, `headSha` and `agent`.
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

/** The `owner/repo` of a Repo aggregate id. */
const repoOf = (id: string) => id.slice((instanceOfKey(id)?.length ?? -1) + 1);

/** The status of a Run of the Repo that ended. */
const endedStatus = (outcome: RepoRunOutcome) => (outcome === "done" ? ("completed" as const) : ("failed" as const));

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
	version: 5,
	from: [PullRequest, Repo, StewardSession, ApprovalsQueue, ClassifierRun, ReviewRun],
	key: Schema.String,
	keyOf: {
		RunStarted: instanceOf,
		StepRecorded: instanceOf,
		RunWoke: instanceOf,
		RunSignalled: instanceOf,
		RunEnded: instanceOf,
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
		RunStarted: (state, event, { source }) => ({
			runs: {
				...state.runs,
				[event.run]: {
					kind: event.workflow,
					owner: source.id,
					status: "running" as const,
					input: event.input,
					paidBy: event.paidBy,
					...(event.at !== undefined && { startedAt: event.at }),
				},
			},
		}),
		StepRecorded: (state, event) => changed(state, event.run, { status: event.sleep === undefined ? "running" : "waiting" }),
		RunWoke: (state, event) => changed(state, event.run, { status: "running" }),
		RunSignalled: (state, event) => (event.woke ? changed(state, event.run, { status: "running" }) : state),
		RunEnded: (state, event) =>
			changed(state, event.run, { status: event.outcome === "done" ? "completed" : event.outcome, ...(event.at !== undefined && { endedAt: event.at }) }),
		ConfigCheckRequested: (state, event, { source }) => ({
			runs: { ...state.runs, [event.run]: repoRunRow("openship.repo-config-check", source, event, event.pullRequest) },
		}),
		ConfigCheckEnded: (state, event) => changed(state, event.run, { status: endedStatus(event.outcome), endedAt: event.at }),
		StampRequested: (state, event, { source }) => ({ runs: { ...state.runs, [event.run]: repoRunRow("openship.merge-queue-stamp", source, event) } }),
		StampEnded: (state, event) => changed(state, event.run, { status: endedStatus(event.outcome), endedAt: event.at }),
		// A Steward session: one Run for each session of a pull request.
		StewardSessionStarted: (state, event, { source }) => ({
			runs: {
				...state.runs,
				[event.run]: {
					kind: "openship.steward",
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
			changed(state, event.run, { status: event.outcome === "done" ? "completed" : event.outcome, endedAt: event.at }),
		// An Approvals evaluation (`owner/repo#n/approvals/<sha>/<request ID>`) on the queue of its pull request.
		EvaluationBegan: (state, { request }, { source, at }) => {
			const pr = /^(.+)#(\d+)$/.exec(runOfId(source.id));
			return {
				runs: {
					...state.runs,
					[request.run]: {
						kind: "openship.approvals",
						owner: source.id,
						status: "running" as const,
						...(pr && { repo: pr[1]!, pullRequest: Number(pr[2]) }),
						headSha: request.headSha,
						startedAt: DateTime.toEpochMillis(at),
					},
				},
			};
		},
		ApprovalsEvaluated: (state, { request, outcome }, { at }) =>
			changed(state, request.run, { status: outcome === "done" ? "completed" : "failed", endedAt: DateTime.toEpochMillis(at) }),
		PolicyChangeStarted: (state, event, { source }) => ({
			runs: {
				...state.runs,
				[event.run]: { kind: "openship.policy-change", owner: source.id, status: "running" as const, repo: repoOf(source.id), startedAt: event.at },
			},
		}),
		PolicyChangeEnded: (state, event) => changed(state, event.run, { status: "completed", endedAt: event.at }),
		// A Classifier run, on its own aggregate. It spends on the Approvals Agent.
		ClassifierRunStarted: (state, event, { source }) => {
			const pr = /^(.+)#(\d+)$/.exec(event.pullRequest);
			return {
				runs: {
					...state.runs,
					[event.run]: {
						kind: "openship.classifier",
						owner: source.id,
						status: "running" as const,
						paidBy: event.paidBy,
						...(pr && { repo: pr[1]!, pullRequest: Number(pr[2]) }),
						headSha: event.headSha,
						agent: "approvals",
						startedAt: event.at,
					},
				},
			};
		},
		ClassifierResultRecorded: (state, event, { source }) =>
			changed(state, runOfId(source.id), { status: event.outcome === "done" ? "completed" : event.outcome, endedAt: event.at }),
		ReviewRunOpened: (state, { run }, { source }) => ({
			runs: {
				...state.runs,
				[run.name]: {
					kind: REVIEW_KIND,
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
			changed(state, event.run, { status: event.outcome === "done" ? "completed" : event.outcome, ...(event.at !== null && { endedAt: event.at }) }),
	},
}) {}

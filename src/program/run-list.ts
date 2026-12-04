// The Run list: one row for each Run of an Instance, for the dashboard. It folds the events of the aggregates that hold
// Runs into one view per Instance, so the dashboard reads one key and not every aggregate. The Runs of the step engine
// feed it from the pull request aggregate. A Run kind that moves to a saga feeds it from the events of its own aggregate:
// add that aggregate to `from`, add its events to `keyOf` and `evolve`, and bump `version`.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { instanceOfKey } from "./instance-id.ts";
import { PullRequest } from "./pull-request.ts";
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

/** The Runs of each Instance, keyed by the Instance id. */
export class RunList extends Domain.View("RunList", {
	from: [PullRequest, ReviewRun],
	version: 2,
	key: Schema.String,
	keyOf: {
		RunStarted: instanceOf,
		StepRecorded: instanceOf,
		RunWoke: instanceOf,
		RunSignalled: instanceOf,
		RunEnded: instanceOf,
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

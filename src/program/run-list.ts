// The Run list: one row for each Run of an Instance, for the dashboard. It folds the events of the aggregates that hold
// Runs into one view per Instance, so the dashboard reads one key and not every aggregate. The Runs of the step engine
// feed it from the pull request aggregate. A Run kind that moves to a saga feeds it from the events of its own aggregate:
// add that aggregate to `from`, add its events to `keyOf` and `evolve`, and bump `version`.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { instanceOfKey } from "./instance-id.ts";
import { PullRequest } from "./pull-request.ts";
import { StewardSession } from "./steward-session.ts";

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
	from: [PullRequest, StewardSession],
	key: Schema.String,
	keyOf: {
		RunStarted: instanceOf,
		StepRecorded: instanceOf,
		RunWoke: instanceOf,
		RunSignalled: instanceOf,
		RunEnded: instanceOf,
		StewardSessionStarted: instanceOf,
		StewardStepRecorded: instanceOf,
		StewardSessionWoke: instanceOf,
		StewardSessionEnded: instanceOf,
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
	},
}) {}

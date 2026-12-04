// Stories of the Approvals evaluations on the pull request aggregate: the rules that decide when an evaluation runs,
// sleeps and wakes. An evaluation that waits for a `max_age` to run out sleeps until that time, and the Run wakes then,
// so the Check changes with no new event. The Approvals rules that decide an approval run inside the step of the
// evaluation (src/approvals), and the Approvals test files cover them.
import * as Domain from "@alchemy.run/domain";
import { Story } from "@alchemy.run/domain/Story";
import * as Effect from "effect/Effect";
import { describe, it } from "vitest";
import { objectKey, SELF_HOSTED } from "../src/program/instance-id.ts";
import {
	DuplicateRequest,
	EndRun,
	PullRequest,
	pullRequestOf,
	RecordStep,
	RunEnded,
	RunStarted,
	runOwnerOf,
	RunWoke,
	StaleStep,
	StartRun,
	StepRecorded,
	WakeRun,
} from "../src/program/pull-request.ts";

/** The pull request aggregate alone, with no policy that carries out the Runs. */
class PullRequests extends Domain.Model("PullRequests", { aggregates: [PullRequest] }) {}

const story = Story.make(PullRequests, {});
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps) as Effect.Effect<void, unknown>);

const ID = pullRequestOf(SELF_HOSTED, "acme/app#7")!;
const pr = PullRequest.ref(ID);
const EVALUATION = "acme/app#7/approvals/head1/delivery-1";
/** The time at which the `max_age` of the approval runs out. */
const WAKE_AT = Date.parse("2026-01-01T01:00:00.000Z");
const INPUT = { owner: "acme", repo: "app", number: 7, headSha: "head1", wakeAt: WAKE_AT };
const WORKFLOW = { workflow: "openship.approvals", phase: "evaluate", input: INPUT, paidBy: { kind: "instance" } };

const start = (requestId: string, name = EVALUATION) => new StartRun({ pullRequest: ID, name, requestId, again: "never", ...WORKFLOW });
const started = new RunStarted({ run: EVALUATION, requestId: "delivery-1", ...WORKFLOW });
const sleep = new RecordStep({ pullRequest: ID, run: EVALUATION, steps: 0, phase: "evaluate", state: null, sleep: { until: WAKE_AT } });
const slept = new StepRecorded({ run: EVALUATION, steps: 1, phase: "evaluate", state: null, sleep: { until: WAKE_AT } });
const wake = (steps = 1) => new WakeRun({ pullRequest: ID, run: EVALUATION, steps });

describe("An Approvals evaluation on the pull request aggregate", () => {
	it("starts one evaluation for each webhook delivery, and none for a delivery that comes again", () =>
		run(
			Story.when(start("delivery-1")),
			Story.then(pr, started),
			Story.when(start("delivery-1", "acme/app#7/approvals/head1/delivery-1-again")),
			Story.rejected(new DuplicateRequest()),
		));

	it("records a step that sleeps until a max_age runs out, and wakes the evaluation at that step", () =>
		run(
			Story.given(pr, started),
			Story.when(sleep),
			Story.then(pr, slept),
			Story.when(wake()),
			Story.then(pr, new RunWoke({ run: EVALUATION, steps: 1 })),
		));

	it("records nothing for a wake of a step that the evaluation passed", () =>
		run(
			Story.given(pr, started, slept, new RunWoke({ run: EVALUATION, steps: 1 }), new StepRecorded({ run: EVALUATION, steps: 2, phase: "evaluate", state: null })),
			Story.when(wake()),
			Story.then(pr),
		));

	it("records nothing for a wake after the evaluation ended", () =>
		run(Story.given(pr, started, slept, new RunEnded({ run: EVALUATION, outcome: "done" })), Story.when(wake()), Story.then(pr)));

	it("records no second result for a step after it woke and recorded", () =>
		run(
			Story.given(pr, started, slept, new RunWoke({ run: EVALUATION, steps: 1 })),
			Story.when(new EndRun({ pullRequest: ID, run: EVALUATION, steps: 1, outcome: "done" })),
			Story.then(pr, new RunEnded({ run: EVALUATION, outcome: "done" })),
			Story.when(new EndRun({ pullRequest: ID, run: EVALUATION, steps: 1, outcome: "done" })),
			Story.rejected(new StaleStep()),
		));
});

describe("The Runs of a Repo", () => {
	it("keeps a Policy change Run and a Merge queue stamp on the aggregate of their Repo, and a pull request Run on its pull request", ({ expect }) => {
		expect(runOwnerOf(SELF_HOSTED, "acme/app/policy-change/delivery-1")).toBe(objectKey(SELF_HOSTED, "acme/app"));
		expect(runOwnerOf(SELF_HOSTED, "acme/app/merge-queue/sha1/delivery-1")).toBe(objectKey(SELF_HOSTED, "acme/app"));
		expect(runOwnerOf(SELF_HOSTED, EVALUATION)).toBe(ID);
	});
});

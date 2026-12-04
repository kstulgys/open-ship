// Stories of the pull request aggregate: the rules that decide when a Review Run starts, and which step results it
// records. The Review Runs of the Instance program run on these rules.
import * as Domain from "@alchemy.run/domain";
import { Story } from "@alchemy.run/domain/Story";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { SELF_HOSTED } from "../src/program/instance-id.ts";
import { stepKey } from "../src/program/runs.ts";
import {
	DuplicateRequest,
	EndRun,
	PaymentRefused,
	PullRequest,
	pullRequestOf,
	RecordStep,
	RecordWritten,
	RefusePayment,
	RunActive,
	RunEnded,
	RunExists,
	RunStarted,
	StaleStep,
	StartRun,
	StepRecorded,
	WriteRecord,
} from "../src/program/pull-request.ts";

/** The pull request aggregate alone, with no policy that carries out the Runs. */
class PullRequests extends Domain.Model("PullRequests", { aggregates: [PullRequest] }) {}

const story = Story.make(PullRequests, {});
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps) as Effect.Effect<void, unknown>);

const ID = pullRequestOf(SELF_HOSTED, "acme/app#7")!;
const pr = PullRequest.ref(ID);
const REVIEW = "acme/app#7/review/head1";
const WORKFLOW = { workflow: "openship.review", phase: "start", input: { level: "quick" }, paidBy: { kind: "instance" } };

const start = (requestId: string, again: "never" | "when-idle" = "never", name = REVIEW) =>
	new StartRun({ pullRequest: ID, name, requestId, again, ...WORKFLOW });
const started = (run: string, requestId: string, again?: { name: string; count: number }) =>
	new RunStarted({ run, requestId, ...(again && { again }), ...WORKFLOW });

describe("The pull request aggregate", () => {
	it("names its id after the Instance and the pull request of a Run name or a record key", ({ expect }) => {
		expect(pullRequestOf(SELF_HOSTED, "acme/app#7/review/head1")).toBe("self-hosted/acme/app#7");
		expect(pullRequestOf(SELF_HOSTED, "acme/app#7")).toBe("self-hosted/acme/app#7");
		expect(pullRequestOf(SELF_HOSTED, "acme/app/review")).toBeUndefined();
	});

	it("starts a Run and replies with its name", () =>
		run(Story.when(start("d-1")), Story.then(pr, started(REVIEW, "d-1")), Story.replied({ run: REVIEW })));

	it("starts nothing for a webhook delivery that started a Run before", () =>
		run(Story.given(pr, started(REVIEW, "d-1")), Story.when(start("d-1", "when-idle", "acme/app#7/review/head2")), Story.rejected(new DuplicateRequest())));

	it("starts nothing for a Run name that exists, unless the request asks for another Run", () =>
		run(Story.given(pr, started(REVIEW, "d-1")), Story.when(start("d-2")), Story.rejected(new RunExists())));

	it("starts no other Run of a name while its latest Run runs", () =>
		run(Story.given(pr, started(REVIEW, "d-1")), Story.when(start("d-2", "when-idle")), Story.rejected(new RunActive())));

	it("starts the next Run of a name when its latest Run ended, and numbers it", () =>
		run(
			Story.given(pr, started(REVIEW, "d-1"), new RunEnded({ run: REVIEW, outcome: "done" })),
			Story.when(start("d-2", "when-idle")),
			Story.then(pr, started(`${REVIEW}/2`, "d-2", { name: REVIEW, count: 2 })),
			Story.replied({ run: `${REVIEW}/2` }),
			Story.when(start("d-3", "when-idle")),
			Story.rejected(new RunActive()),
		));

	it("records a 402 refusal of an agent session for a running Run only", () =>
		run(
			Story.given(pr, started(REVIEW, "d-1")),
			Story.when(new RefusePayment({ pullRequest: ID, run: REVIEW, agent: "lens/correctness" })),
			Story.then(pr, new PaymentRefused({ run: REVIEW, agent: "lens/correctness" })),
			Story.when(new RefusePayment({ pullRequest: ID, run: "acme/app#7/review/other", agent: "lens/correctness" })),
			Story.then(pr),
		));

	it("records the result of a step once: a step that runs again after a restart records nothing", () =>
		run(
			Story.given(pr, started(REVIEW, "d-1")),
			Story.when(new RecordStep({ pullRequest: ID, run: REVIEW, steps: 0, phase: "checkout", state: { checkId: 1 } })),
			Story.then(pr, new StepRecorded({ run: REVIEW, steps: 1, phase: "checkout", state: { checkId: 1 } })),
			Story.when(new RecordStep({ pullRequest: ID, run: REVIEW, steps: 0, phase: "checkout", state: { checkId: 2 } })),
			Story.rejected(new StaleStep()),
		));

	it("ends a Run once, and records no step after its end", () =>
		run(
			Story.given(pr, started(REVIEW, "d-1")),
			Story.when(new EndRun({ pullRequest: ID, run: REVIEW, steps: 0, outcome: "failed" })),
			Story.then(pr, new RunEnded({ run: REVIEW, outcome: "failed" })),
			Story.when(new EndRun({ pullRequest: ID, run: REVIEW, steps: 0, outcome: "done" })),
			Story.rejected(new StaleStep()),
			Story.when(new RecordStep({ pullRequest: ID, run: REVIEW, steps: 0, phase: "post", state: null })),
			Story.rejected(new StaleStep()),
		));

	it("records no step for a Run that it does not hold", () =>
		run(Story.when(new RecordStep({ pullRequest: ID, run: REVIEW, steps: 0, phase: "checkout", state: null })), Story.rejected(new StaleStep())));

	it("keeps the records of its Reviews", () =>
		run(
			Story.when(new WriteRecord({ pullRequest: ID, key: "acme/app#7/last-review", value: { sha: "head1" } })),
			Story.then(pr, new RecordWritten({ key: "acme/app#7/last-review", value: { sha: "head1" } })),
		));
});

describe("Run steps", () => {
	it("runs the Approvals Runs of one pull request one at a time, and each other Run on its own", () => {
		const first = stepKey(ID, "acme/app#7/approvals/head1/delivery-1");
		const second = stepKey(ID, "acme/app#7/approvals/head2/delivery-2");
		const review = stepKey(ID, "acme/app#7/review/head1");
		const steward = stepKey(ID, "acme/app#7/steward");

		expect(second).toBe(first);
		expect(new Set([first, review, steward]).size).toBe(3);
	});
});

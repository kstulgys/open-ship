// Stories of a Classifier run as a Domain saga. A start records the run on its `ClassifierRun` aggregate, and the
// `ClassifierRuns` policy starts the `RunClassifier` saga. The saga prepares the run, asks the Classifier, posts what
// its tools staged, and records the result with `RecordClassifierResult`; the policy then requests an Approvals
// evaluation. A Spend limit or a 402 stops the run with an error result. The Classifier engine is the stubbed
// `ClassifierWork`: the Classifier test files cover what a run asks the model and writes on the Forge.
import * as Domain from "@alchemy.run/domain";
import { Story } from "@alchemy.run/domain/Story";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, it } from "vitest";
import { ApprovalsQueue, ApprovalsRequested, type ApprovalsRequestEntry } from "../src/approvals/approvals-state.ts";
import {
	ClassifierResultRecorded,
	ClassifierRun,
	ClassifierRunExists,
	ClassifierRunStarted,
	RecordClassifierResult,
	StartClassifierRun,
} from "../src/approvals/classifier-run.ts";
import { classifierHandlers, ClassifierRuns, ClassifierWork, RunClassifier } from "../src/approvals/classifier-sagas.ts";
import { NeverStops } from "../src/program/saga-runs.ts";

class ClassifierStories extends Domain.Model("ClassifierStories", {
	aggregates: [ClassifierRun, ApprovalsQueue],
	policies: [ClassifierRuns],
	sagas: [RunClassifier],
}) {}

const story = Story.make(ClassifierStories, { layer: classifierHandlers.pipe(Layer.provide(NeverStops)), stub: [ClassifierWork] });
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps) as Effect.Effect<void, unknown>);

const START = Date.parse("2026-01-01T00:00:00.000Z");
const RUN = "acme/app#1/classifier/change_risk/head1/abc123";
const KEY = `self-hosted/${RUN}`;
const PR = "acme/app#1";
const runRef = ClassifierRun.ref(KEY);
const queue = ApprovalsQueue.ref(`self-hosted/${PR}`);
const INPUT = {
	owner: "acme",
	repo: "app",
	number: 1,
	headSha: "head1",
	title: "Add a file",
	body: "",
	baseRef: "main",
	definition: { name: "change_risk", model: "classifier", outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } } },
};
const PAID_BY = { type: "instance" };
const ARGS = { instance: "self-hosted", run: RUN };

const start = new StartClassifierRun({ run: KEY, name: RUN, pullRequest: PR, headSha: "head1", input: INPUT, paidBy: PAID_BY });
const started = new ClassifierRunStarted({ run: RUN, pullRequest: PR, headSha: "head1", input: INPUT, paidBy: PAID_BY, at: START });

/** The evaluation that a stored result requests: one for each run, whose command ID names the run. */
const evaluation: ApprovalsRequestEntry = {
	requestId: `${RUN}/done`,
	run: `${PR}/approvals/head1/${RUN}/done`,
	headSha: "head1",
	cause: { type: "event" },
};

describe("A Classifier run", () => {
	it("answers: the saga prepares, classifies, posts and records the answer, and Approvals evaluates again", () => {
		const answered = { status: "answered" as const, outputs: { risk: "low" }, payerLine: "Instance Credential", at: START };
		return run(
			Story.clock(START),
			Story.when(start),
			Story.then(runRef, started),
			Story.call(ClassifierWork.prepare, ARGS),
			Story.succeed(ClassifierWork.prepare, { type: "ok", result: null }),
			Story.call(ClassifierWork.classify, ARGS),
			Story.succeed(ClassifierWork.classify, { type: "ok", result: answered }),
			Story.call(ClassifierWork.post, ARGS),
			Story.succeed(ClassifierWork.post, { type: "ok", result: null }),
			Story.call(ClassifierWork.clean, ARGS),
			Story.succeed(ClassifierWork.clean, undefined),
			Story.then(runRef, new ClassifierResultRecorded({ outcome: "done", result: answered, at: START })),
			Story.then(queue, new ApprovalsRequested({ request: evaluation })),
			Story.saga(RunClassifier, KEY, { _tag: "Completed", result: undefined }),
		);
	});

	it("passes its budget: the result is incomplete, and Approvals evaluates again", () => {
		const incomplete = { status: "incomplete" as const, reason: "the run passed its budget of $0.001" };
		return run(
			Story.clock(START),
			Story.when(start),
			Story.then(runRef, started),
			Story.call(ClassifierWork.prepare, ARGS),
			Story.succeed(ClassifierWork.prepare, { type: "ok", result: null }),
			Story.call(ClassifierWork.classify, ARGS),
			Story.succeed(ClassifierWork.classify, { type: "ok", result: incomplete }),
			Story.call(ClassifierWork.post, ARGS),
			Story.succeed(ClassifierWork.post, { type: "ok", result: null }),
			Story.call(ClassifierWork.clean, ARGS),
			Story.succeed(ClassifierWork.clean, undefined),
			Story.then(runRef, new ClassifierResultRecorded({ outcome: "done", result: incomplete, at: START })),
			Story.then(queue, new ApprovalsRequested({ request: evaluation })),
			Story.saga(RunClassifier, KEY, { _tag: "Completed", result: undefined }),
		);
	});

	it("stops at a Spend limit: the result is an error that names the limit, and nothing posts", () => {
		const stop = { reason: "spend" as const, title: "Stopped: Spend limit reached", message: "the Approvals Spend limit of acme/app is reached" };
		const result = { status: "error" as const, reason: "Spend limit: the Approvals Spend limit of acme/app is reached" };
		return run(
			Story.clock(START),
			Story.when(start),
			Story.then(runRef, started),
			Story.call(ClassifierWork.prepare, ARGS),
			Story.succeed(ClassifierWork.prepare, { type: "ok", result: null }),
			Story.call(ClassifierWork.classify, ARGS),
			Story.succeed(ClassifierWork.classify, { type: "stop", stop }),
			Story.call(ClassifierWork.stop, { ...ARGS, stop }),
			Story.succeed(ClassifierWork.stop, undefined),
			Story.then(runRef, new ClassifierResultRecorded({ outcome: "stopped", result, at: START })),
			Story.then(queue, new ApprovalsRequested({ request: evaluation })),
			Story.saga(RunClassifier, KEY, { _tag: "Completed", result: undefined }),
		);
	});

	it("stops at a 402 of the model provider: the result is an error with the model payment limit message", () => {
		const stop = { reason: "payment" as const, title: "Stopped: model payment limit reached", message: "the model payment limit is reached.", pausable: true };
		const result = { status: "error" as const, reason: "the model payment limit is reached." };
		return run(
			Story.clock(START),
			Story.when(start),
			Story.then(runRef, started),
			Story.call(ClassifierWork.prepare, ARGS),
			Story.succeed(ClassifierWork.prepare, { type: "ok", result: null }),
			Story.call(ClassifierWork.classify, ARGS),
			Story.succeed(ClassifierWork.classify, { type: "stop", stop }),
			Story.call(ClassifierWork.stop, { ...ARGS, stop }),
			Story.succeed(ClassifierWork.stop, undefined),
			Story.then(runRef, new ClassifierResultRecorded({ outcome: "stopped", result, at: START })),
			Story.then(queue, new ApprovalsRequested({ request: evaluation })),
			Story.saga(RunClassifier, KEY, { _tag: "Completed", result: undefined }),
		);
	});

	it("ends with no result and requests nothing when the Forge refuses access", () =>
		run(
			Story.clock(START),
			Story.when(start),
			Story.then(runRef, started),
			Story.call(ClassifierWork.prepare, ARGS),
			Story.succeed(ClassifierWork.prepare, { type: "forge", message: "Open Ship has no access to acme/app" }),
			Story.call(ClassifierWork.clean, ARGS),
			Story.succeed(ClassifierWork.clean, undefined),
			Story.then(runRef, new ClassifierResultRecorded({ outcome: "failed", result: null, at: START })),
			Story.then(queue),
			Story.saga(RunClassifier, KEY, { _tag: "Completed", result: undefined }),
		));

	it("starts once: a start that comes again is refused, and a result that comes again records nothing", () => {
		const failed = { status: "error" as const, reason: "the run did not finish: 422 Unprocessable Entity" };
		return run(
			Story.clock(START),
			Story.given(runRef, started, new ClassifierResultRecorded({ outcome: "failed", result: failed, at: START })),
			Story.when(start),
			Story.rejected(new ClassifierRunExists()),
			Story.when(new RecordClassifierResult({ run: KEY, outcome: "done", result: null })),
			Story.then(runRef),
		);
	});
});

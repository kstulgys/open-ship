// Stories of the Approvals evaluations as Domain sagas: the queue of a pull request runs one evaluation at a time, a
// request that comes again queues nothing, and a Policy change Run evaluates its pull requests one at a time, each
// after the Check of every pull request waits. The Approvals engine is the stubbed `ApprovalsWork`: the Approvals test
// files cover what an evaluation decides and writes.
import * as Domain from "@alchemy.run/domain";
import { Story } from "@alchemy.run/domain/Story";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, it } from "vitest";
import {
	ApprovalsEvaluations,
	approvalsHandlers,
	ApprovalsWork,
	EvaluateApprovals,
	PolicyChange,
	PolicyChangeStart,
} from "../src/approvals/approvals-sagas.ts";
import {
	ApprovalsEvaluated,
	ApprovalsQueue,
	ApprovalsRequested,
	type ApprovalsRequestEntry,
	EvaluationBegan,
	RequestApprovals,
} from "../src/approvals/approvals-state.ts";
import { PolicyChangeEnded, PolicyChangeStarted, Repo, StartPolicyChange } from "../src/program/repo.ts";
import { NeverStops } from "../src/program/saga-runs.ts";

class ApprovalsStories extends Domain.Model("ApprovalsStories", {
	aggregates: [ApprovalsQueue, Repo],
	policies: [ApprovalsEvaluations, PolicyChangeStart],
	sagas: [EvaluateApprovals, PolicyChange],
}) {}

const story = Story.make(ApprovalsStories, { layer: approvalsHandlers.pipe(Layer.provide(NeverStops)), stub: [ApprovalsWork] });
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps) as Effect.Effect<void, unknown>);

const START = Date.parse("2026-01-01T00:00:00.000Z");
const PR1 = "self-hosted/acme/app#1";
const PR2 = "self-hosted/acme/app#2";
const queue1 = ApprovalsQueue.ref(PR1);
const queue2 = ApprovalsQueue.ref(PR2);

/** A request of a webhook delivery for the head commit `sha` of pull request 1. */
const delivery = (id: string, sha = "head1"): ApprovalsRequestEntry => ({
	requestId: id,
	run: `acme/app#1/approvals/${sha}/${id}`,
	headSha: sha,
	cause: { type: "event" },
});

describe("The Approvals queue of a pull request", () => {
	it("runs one evaluation at a time: a request that comes while one runs waits for its end", () => {
		const first = delivery("delivery-1");
		const second = delivery("delivery-2", "head2");
		return run(
			Story.clock(START),
			Story.when(new RequestApprovals({ pullRequest: PR1, request: first })),
			Story.then(queue1, new ApprovalsRequested({ request: first }), new EvaluationBegan({ request: first })),
			Story.call(ApprovalsWork.evaluate, { pullRequest: "acme/app#1", request: first }),
			Story.when(new RequestApprovals({ pullRequest: PR1, request: second })),
			Story.then(queue1, new ApprovalsRequested({ request: second })),
			Story.succeed(ApprovalsWork.evaluate, { outcome: "done" }),
			Story.then(
				queue1,
				new ApprovalsEvaluated({ request: first, outcome: "done" }),
				new EvaluationBegan({ request: second }),
			),
			Story.call(ApprovalsWork.evaluate, { pullRequest: "acme/app#1", request: second }),
			Story.succeed(ApprovalsWork.evaluate, { outcome: "failed" }),
			Story.then(queue1, new ApprovalsEvaluated({ request: second, outcome: "failed" })),
			Story.saga(EvaluateApprovals, `self-hosted/${first.run}`, { _tag: "Completed", result: undefined }),
			Story.saga(EvaluateApprovals, `self-hosted/${second.run}`, { _tag: "Completed", result: undefined }),
		);
	});

	it("queues nothing for a request that waits or runs already", () => {
		const first = delivery("delivery-1");
		return run(
			Story.clock(START),
			Story.when(new RequestApprovals({ pullRequest: PR1, request: first })),
			Story.then(queue1, new ApprovalsRequested({ request: first }), new EvaluationBegan({ request: first })),
			Story.call(ApprovalsWork.evaluate, { request: first }),
			Story.when(new RequestApprovals({ pullRequest: PR1, request: first })),
			Story.then(queue1),
			Story.succeed(ApprovalsWork.evaluate, { outcome: "done" }),
			Story.then(queue1, new ApprovalsEvaluated({ request: first, outcome: "done" })),
		);
	});
});

describe("A Policy change Run", () => {
	const RUN = "acme/app/policy-change/push-1";
	const KEY = `self-hosted/${RUN}`;
	const change = Repo.ref("self-hosted/acme/app");
	const entry = (number: number, step: "wait" | "evaluate"): ApprovalsRequestEntry => ({
		requestId: `${RUN}/${step}`,
		run: `acme/app#${number}/approvals/head${number}/${RUN}/${step}`,
		headSha: `head${number}`,
		cause: step === "wait" ? { type: "policy-wait", run: RUN, branch: "main" } : { type: "policy-change", run: RUN, branch: "main", number },
	});

	it("sets every Check to wait, then evaluates the pull requests one at a time", () =>
		run(
			Story.clock(START),
			Story.when(new StartPolicyChange({ repo: "self-hosted/acme/app", run: RUN })),
			Story.then(change, new PolicyChangeStarted({ run: RUN, at: START })),
			Story.call(ApprovalsWork.listPolicyChange, { instance: "self-hosted", repo: "acme/app" }),
			Story.succeed(ApprovalsWork.listPolicyChange, {
				listing: { branch: "main", rooted: true, pulls: [{ number: 1, headSha: "head1" }, { number: 2, headSha: "head2" }] },
			}),
			// Each Check waits first; then pull request 1 is requested, and waits in its queue for the waiting Check.
			Story.then(
				queue1,
				new ApprovalsRequested({ request: entry(1, "wait") }),
				Story.anyOrder(new EvaluationBegan({ request: entry(1, "wait") }), new ApprovalsRequested({ request: entry(1, "evaluate") })),
			),
			Story.then(queue2, new ApprovalsRequested({ request: entry(2, "wait") }), new EvaluationBegan({ request: entry(2, "wait") })),
			Story.call("wait-1", ApprovalsWork.evaluate, { pullRequest: "acme/app#1", request: entry(1, "wait") }),
			Story.call("wait-2", ApprovalsWork.evaluate, { pullRequest: "acme/app#2", request: entry(2, "wait") }),
			Story.succeed("wait-2", ApprovalsWork.evaluate, { outcome: "done" }),
			Story.then(queue2, new ApprovalsEvaluated({ request: entry(2, "wait"), outcome: "done" })),
			Story.succeed("wait-1", ApprovalsWork.evaluate, { outcome: "done" }),
			Story.then(
				queue1,
				new ApprovalsEvaluated({ request: entry(1, "wait"), outcome: "done" }),
				new EvaluationBegan({ request: entry(1, "evaluate") }),
			),
			// Pull request 2 is requested only after the result of pull request 1.
			Story.call(ApprovalsWork.evaluate, { pullRequest: "acme/app#1", request: entry(1, "evaluate") }),
			Story.then(queue2),
			Story.succeed(ApprovalsWork.evaluate, { outcome: "done" }),
			Story.then(queue1, new ApprovalsEvaluated({ request: entry(1, "evaluate"), outcome: "done" })),
			Story.then(queue2, new ApprovalsRequested({ request: entry(2, "evaluate") }), new EvaluationBegan({ request: entry(2, "evaluate") })),
			Story.call(ApprovalsWork.evaluate, { pullRequest: "acme/app#2", request: entry(2, "evaluate") }),
			Story.succeed(ApprovalsWork.evaluate, { outcome: "failed" }),
			Story.then(queue2, new ApprovalsEvaluated({ request: entry(2, "evaluate"), outcome: "failed" })),
			Story.then(change, new PolicyChangeEnded({ run: RUN, at: START })),
			Story.saga(PolicyChange, KEY, { _tag: "Completed", result: undefined }),
		));

	it("starts nothing for a push that comes again", () =>
		run(
			Story.clock(START),
			Story.given(change, new PolicyChangeStarted({ run: RUN, at: START })),
			Story.when(new StartPolicyChange({ repo: "self-hosted/acme/app", run: RUN })),
			Story.then(change),
		));

	it("writes nothing with Approvals off, and ends", () =>
		run(
			Story.clock(START),
			Story.when(new StartPolicyChange({ repo: "self-hosted/acme/app", run: RUN })),
			Story.then(change, new PolicyChangeStarted({ run: RUN, at: START })),
			Story.call(ApprovalsWork.listPolicyChange, { repo: "acme/app" }),
			Story.succeed(ApprovalsWork.listPolicyChange, { listing: null }),
			Story.then(change, new PolicyChangeEnded({ run: RUN, at: START })),
			Story.saga(PolicyChange, KEY, { _tag: "Completed", result: undefined }),
		));
});

// The Run list view: it feeds the dashboard from the events of the aggregate of each Run kind.
import * as Domain from "@alchemy.run/domain";
import { ApprovalsQueue } from "../src/approvals/approvals-state.ts";
import { ClassifierRun } from "../src/approvals/classifier-run.ts";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";
import { instanceId } from "../src/program/instance-id.ts";
import { EndStamp, Repo, RequestConfigCheck, RequestStamp } from "../src/program/repo.ts";
import { ReviewRun } from "../src/program/review-run.ts";
import { RunList } from "../src/program/run-list.ts";
import { recordStep, StartStewardSession, StewardSession, stewardSessionId } from "../src/program/steward-session.ts";

const INSTANCE = instanceId("acme");
class Runs extends Domain.Model("Runs", { aggregates: [Repo, StewardSession, ApprovalsQueue, ClassifierRun, ReviewRun], views: [RunList] }) {}

const program = Runs.layer(Layer.empty).pipe(Layer.provideMerge(Domain.InMemory), Layer.provideMerge(RuntimeContext.phantom));

const run = <A, E>(effect: Effect.Effect<A, E, any>) => Effect.runPromise(Effect.scoped(Effect.provide(effect, program as Layer.Layer<any>)) as Effect.Effect<A, E>);

describe("The RunList view", () => {
	it("holds a row for each Steward session, which shows as stopped when a person ended it", async () => {
		const SESSION = stewardSessionId(INSTANCE, "acme/app", 7);
		const input = { owner: "acme", repo: "app", number: 7, baseRef: "main" };
		const list = await run(
			Effect.gen(function* () {
				const sessions = yield* StewardSession;
				const view = yield* RunList;
				yield* sessions.send(new StartStewardSession({ session: SESSION, base: "acme/app#7/steward", input, paidBy: { type: "instance" }, onPush: false, at: 1_000 }));
				const state = yield* sessions.get(SESSION);
				yield* sessions.send(recordStep(SESSION, state.session, state.step, { end: "stopped" }, 3_000));
				// The view follows the aggregate: read it until it has the last event.
				for (let tries = 0; ; tries++) {
					const found = Option.getOrUndefined(yield* view.get(INSTANCE));
					if (found?.runs["acme/app#7/steward"]?.status === "stopped" || tries === 100) return found!;
					yield* Effect.sleep("20 millis");
				}
			}),
		);
		expect(list.runs["acme/app#7/steward"]).toMatchObject({ kind: "openship.steward", owner: SESSION, status: "stopped", startedAt: 1_000, endedAt: 3_000 });
	});

	it("holds a row for each Run of the Repo: a Repo config check and a Merge queue stamp", async () => {
		const REPO = "acme/acme/app";
		const CHECK = "acme/app#7/repo-config-check/abc1234";
		const STAMP = "acme/app/merge-queue/def5678/delivery-1";
		const list = await run(
			Effect.gen(function* () {
				const repos = yield* Repo;
				const view = yield* RunList;
				yield* repos.send(new RequestConfigCheck({ repo: REPO, run: CHECK, pullRequest: 7, headSha: "abc1234" }));
				yield* repos.send(new RequestStamp({ repo: REPO, run: STAMP, headSha: "def5678", headRef: "gh-readonly-queue/main/pr-7", baseRef: "main" }));
				yield* repos.send(new EndStamp({ repo: REPO, run: STAMP, outcome: "failed" }));
				for (let tries = 0; ; tries++) {
					const state = Option.getOrUndefined(yield* view.get(INSTANCE));
					if (state?.runs[STAMP]?.status === "failed" || tries === 100) return state!;
					yield* Effect.sleep("20 millis");
				}
			}),
		);
		expect(list.runs[CHECK]).toMatchObject({ kind: "openship.repo-config-check", owner: REPO, status: "running", repo: "acme/app", pullRequest: 7, headSha: "abc1234" });
		expect(list.runs[STAMP]).toMatchObject({ kind: "openship.merge-queue-stamp", owner: REPO, status: "failed", repo: "acme/app", headSha: "def5678" });
		expect(list.runs[STAMP]?.pullRequest).toBeUndefined();
	});

	it("has no row for an Instance with no Run", async () => {
		expect(Option.isNone(await run(Effect.flatMap(RunList, (view) => view.get(instanceId("other")))))).toBe(true);
	});
});

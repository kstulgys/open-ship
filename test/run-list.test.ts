// The Run list view and the legacy record read: the two read sides that let the Run kinds move from the step engine to
// sagas one at a time. The Run list feeds the dashboard from the events of the aggregates; `recordOf` answers an old
// record key from the new state of a Run kind that moved, and from the aggregate records for the rest.
import * as Domain from "@alchemy.run/domain";
import { ApprovalsQueue } from "../src/approvals/approvals-state.ts";
import { ClassifierRun } from "../src/approvals/classifier-run.ts";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";
import { instanceId } from "../src/program/instance-id.ts";
import { LegacyRecords, legacyReader, legacyRecordsLive } from "../src/program/legacy-records.ts";
import { EndRun, PullRequest, RecordStep, StartRun, WriteRecord } from "../src/program/pull-request.ts";
import { EndStamp, Repo, RequestConfigCheck, RequestStamp } from "../src/program/repo.ts";
import { ReviewRun } from "../src/program/review-run.ts";
import { RunList } from "../src/program/run-list.ts";
import { runRecords } from "../src/program/runs.ts";
import { StewardSession } from "../src/program/steward-session.ts";

const INSTANCE = instanceId("acme");
const PR = "acme/acme/app#7";

class Runs extends Domain.Model("Runs", { aggregates: [PullRequest, Repo, StewardSession, ApprovalsQueue, ClassifierRun, ReviewRun], views: [RunList] }) {}

const program = Runs.layer(Layer.empty).pipe(Layer.provideMerge(Domain.InMemory), Layer.provideMerge(RuntimeContext.phantom));

const run = <A, E>(effect: Effect.Effect<A, E, any>) => Effect.runPromise(Effect.scoped(Effect.provide(effect, program as Layer.Layer<any>)) as Effect.Effect<A, E>);

const start = (name: string, at: number) =>
	new StartRun({ pullRequest: PR, name, requestId: `delivery-${name}`, again: "never", workflow: "openship.review", phase: "start", input: { owner: "acme", repo: "app", number: 7, headSha: "abc1234" }, paidBy: null, at });

describe("The RunList view", () => {
	it("holds a row for each Run of the Instance, with the status that its steps and its end give", async () => {
		const list = await run(
			Effect.gen(function* () {
				const prs = yield* PullRequest;
				const view = yield* RunList;
				yield* prs.send(start("acme/app#7/review/abc1234", 1_000));
				yield* prs.send(start("acme/app#7/steward", 2_000));
				yield* prs.send(new RecordStep({ pullRequest: PR, run: "acme/app#7/steward", steps: 0, phase: "wait", state: null, sleep: {} }));
				yield* prs.send(new EndRun({ pullRequest: PR, run: "acme/app#7/review/abc1234", steps: 0, outcome: "done", at: 3_000 }));
				// The view follows the aggregate: read it until it has the last event.
				for (let tries = 0; ; tries++) {
					const state = Option.getOrUndefined(yield* view.get(INSTANCE));
					if (state?.runs["acme/app#7/review/abc1234"]?.status === "completed" || tries === 100) return state!;
					yield* Effect.sleep("20 millis");
				}
			}),
		);
		expect(list.runs["acme/app#7/review/abc1234"]).toMatchObject({ kind: "openship.review", owner: PR, status: "completed", startedAt: 1_000, endedAt: 3_000 });
		expect(list.runs["acme/app#7/steward"]).toMatchObject({ status: "waiting", startedAt: 2_000 });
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

describe("The legacy record read (recordOf)", () => {
	it("answers the old keys of a Run kind that moved from its reader, and every other key from the aggregate records", async () => {
		const read = await run(
			Effect.gen(function* () {
				const prs = yield* PullRequest;
				yield* prs.send(new WriteRecord({ pullRequest: PR, key: "acme/app#7/review-subscription", value: "octocat" }));
				yield* prs.send(new WriteRecord({ pullRequest: PR, key: "acme/app#7/moved", value: "stale" }));
				const legacy = yield* LegacyRecords;
				const context = yield* Effect.context<never>();
				const records = runRecords(prs, (effect) => Effect.runPromiseWith(context)(effect as Effect.Effect<never>), INSTANCE, legacy);
				return {
					subscription: yield* Effect.promise(() => records.read("acme/app#7/review-subscription")),
					moved: yield* Effect.promise(() => records.read("acme/app#7/moved")),
					missing: yield* Effect.promise(() => records.read("acme/app#7/nothing")),
				};
			}).pipe(
				Effect.provide(
					legacyReader(
						Effect.succeed({
							name: "moved",
							answers: (key: string) => key.endsWith("/moved"),
							read: (instance: string, key: string) => Effect.succeed({ from: "new state", instance, key }),
						}),
					).pipe(Layer.provideMerge(legacyRecordsLive)),
				),
			),
		);
		expect(read.subscription).toBe("octocat");
		expect(read.moved).toEqual({ from: "new state", instance: "acme", key: "acme/app#7/moved" });
		expect(read.missing).toBeNull();
	});

	it("refuses a key that two readers answer", async () => {
		const exit = await run(
			Effect.gen(function* () {
				const legacy = yield* LegacyRecords;
				return yield* Effect.try(() => legacy.readerOf("acme/app#7/moved"));
			}).pipe(
				Effect.provide(
					Layer.mergeAll(
						legacyReader(Effect.succeed({ name: "first", answers: () => true, read: () => Effect.succeed(null) })),
						legacyReader(Effect.succeed({ name: "second", answers: () => true, read: () => Effect.succeed(null) })),
					).pipe(Layer.provideMerge(legacyRecordsLive)),
				),
				Effect.exit,
			),
		);
		expect(String(exit)).toContain("has two readers: first and second");
	});
});

// Stories of the Runs that the Repo aggregate holds: the Repo config check (a policy) and the Merge queue stamp (a saga).
// Each story answers the Forge calls itself, so it shows every write that a Run makes. The behavior tests
// (test/repo-config.test.ts, test/merge-queue.test.ts) run the same Runs on the whole Instance program.
import * as Domain from "@alchemy.run/domain";
import { Story } from "@alchemy.run/domain/Story";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, it } from "vitest";
import { Forge, ForgeFailed } from "../src/forge/forge.external.ts";
import { objectKey, SELF_HOSTED } from "../src/program/instance-id.ts";
import {
	ConfigCheckEnded,
	ConfigCheckRequested,
	EndConfigCheck,
	Repo,
	repoId,
	RequestConfigCheck,
	RequestStamp,
	StampEnded,
	StampRequested,
} from "../src/program/repo.ts";
import { configCheckRun, MergeQueueStamps, RepoConfigCheck, repoRunHandlers, RepoRunSettings, StampMergeGroup, stampRun } from "../src/program/repo-runs.ts";

/** The Repo aggregate with the policies and the saga of its Runs. */
class RepoRuns extends Domain.Model("RepoRuns", { aggregates: [Repo], policies: [RepoConfigCheck, MergeQueueStamps], sagas: [StampMergeGroup] }) {}

const settings = Layer.succeed(RepoRunSettings, {
	of: () => Effect.succeed({ configCheck: {}, approvals: true, defaultPolicy: undefined, log: () => {} }),
});
const story = Story.make(RepoRuns, { layer: repoRunHandlers.pipe(Layer.provide(settings)), stub: [Forge] });
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps) as Effect.Effect<void, unknown>);

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const ACME_APP = { owner: "acme", name: "app" };
const ID = repoId(SELF_HOSTED, ACME_APP);
const repo = Repo.ref(ID);
const PR = { repo: ACME_APP, number: 4 };
const HEAD = "head4".padEnd(40, "0");
const CHECK = configCheckRun(ACME_APP, 4, HEAD);
const INVALID_CONFIG = "review:\n  trigger: always\n";

const GROUP = { headSha: "group1".padEnd(40, "0"), headRef: "gh-readonly-queue/main/pr-1", baseRef: "main" };
const STAMP = stampRun(ACME_APP, GROUP.headSha, "delivery-1");
const STAMP_KEY = objectKey(SELF_HOSTED, STAMP);
const STAMP_ID = `acme/app/merge-queue/${GROUP.headSha}`;
const OBSERVE_POLICY = "version: 1\nmode: observe\nrules: []\n";
const comment = (id: number) => ({ id, body: "Open Ship", author: "open-ship[bot]" });
const checkRun = (conclusion: "neutral" | "failure") => ({ id: 7, name: "Open Ship Approvals", headSha: GROUP.headSha, externalId: STAMP_ID, status: "completed" as const, conclusion });
const unprocessable = () => new ForgeFailed({ message: "Unprocessable Entity", status: 422 });

/** The args of a `createCheck` call, matched in part: `Story.call` matches nested fields in part, but its type asks for whole ones. */
const createdCheck = (check: { readonly externalId: string; readonly conclusion: string; readonly output?: { readonly title: string } }) => ({ check }) as never;

const requestCheck = () => new RequestConfigCheck({ repo: ID, run: CHECK, pullRequest: 4, headSha: HEAD });
const checkRequested = new ConfigCheckRequested({ run: CHECK, pullRequest: 4, headSha: HEAD, at: T0 });
const requestStamp = () => new RequestStamp({ repo: ID, run: STAMP, ...GROUP });
const stampRequested = new StampRequested({ run: STAMP, ...GROUP, at: T0 });

describe("The Repo config check", () => {
	it("comments on the errors of the Repo config, and ends", () =>
		run(
			Story.clock(T0),
			Story.when(requestCheck()),
			Story.then(repo, checkRequested),
			Story.call(Forge.readFile, { instance: SELF_HOSTED, repo: ACME_APP, path: ".open-ship/config.yml", ref: HEAD }),
			Story.succeed(Forge.readFile, INVALID_CONFIG),
			Story.call(Forge.listComments, { pr: PR }),
			Story.succeed(Forge.listComments, []),
			Story.call(Forge.postComment, { pr: PR }),
			Story.succeed(Forge.postComment, comment(1)),
			Story.then(repo, new ConfigCheckEnded({ run: CHECK, outcome: "done", at: T0 })),
		));

	it("says in its comment that it did not finish when a Forge write fails, and ends as failed", () =>
		run(
			Story.clock(T0),
			Story.when(requestCheck()),
			Story.then(repo, checkRequested),
			Story.call(Forge.readFile, { path: ".open-ship/config.yml" }),
			Story.succeed(Forge.readFile, INVALID_CONFIG),
			Story.call(Forge.listComments, { pr: PR }),
			Story.succeed(Forge.listComments, []),
			Story.call(Forge.postComment, { pr: PR }),
			Story.fail(Forge.postComment, unprocessable()),
			// The failure comment: the check looks for its comment again, and posts the reason.
			Story.call(Forge.listComments, { pr: PR }),
			Story.succeed(Forge.listComments, []),
			Story.call(Forge.postComment, { pr: PR }),
			Story.succeed(Forge.postComment, comment(2)),
			Story.then(repo, new ConfigCheckEnded({ run: CHECK, outcome: "failed", at: T0 })),
		));

	it("checks a head commit once: a redelivered event starts nothing", () =>
		run(Story.given(repo, checkRequested), Story.when(requestCheck()), Story.then(repo)));

	it("ends a check once", () =>
		run(
			Story.clock(T0),
			Story.given(repo, checkRequested, new ConfigCheckEnded({ run: CHECK, outcome: "done", at: T0 })),
			Story.when(new EndConfigCheck({ repo: ID, run: CHECK, outcome: "failed" })),
			Story.then(repo),
		));
});

describe("The Merge queue stamp", () => {
	it("posts the stamp on the merge group commit, and ends", () =>
		run(
			Story.clock(T0),
			Story.when(requestStamp()),
			Story.then(repo, stampRequested),
			Story.call(Forge.getDefaultBranch, { repo: ACME_APP }),
			Story.succeed(Forge.getDefaultBranch, "main"),
			Story.call(Forge.readFile, { path: ".open-ship/approvals.yml", ref: "main" }),
			Story.succeed(Forge.readFile, OBSERVE_POLICY),
			Story.call(Forge.listMergeGroupPullRequests, { group: GROUP }),
			Story.succeed(Forge.listMergeGroupPullRequests, []),
			Story.call(Forge.findCheck, { headSha: GROUP.headSha, externalId: STAMP_ID }),
			Story.succeed(Forge.findCheck, undefined),
			Story.call(Forge.createCheck, createdCheck({ externalId: STAMP_ID, conclusion: "neutral" })),
			Story.succeed(Forge.createCheck, checkRun("neutral")),
			Story.then(repo, new StampEnded({ run: STAMP, outcome: "done", at: T0 })),
			Story.saga(StampMergeGroup, STAMP_KEY, { _tag: "Completed", result: undefined }),
		));

	it("posts an unfinished stamp when a Forge read fails, and ends as failed", () =>
		run(
			Story.clock(T0),
			Story.when(requestStamp()),
			Story.then(repo, stampRequested),
			Story.call(Forge.getDefaultBranch, {}),
			Story.succeed(Forge.getDefaultBranch, "main"),
			Story.call(Forge.readFile, { path: ".open-ship/approvals.yml" }),
			Story.succeed(Forge.readFile, OBSERVE_POLICY),
			Story.call(Forge.listMergeGroupPullRequests, {}),
			Story.fail(Forge.listMergeGroupPullRequests, unprocessable()),
			// The unfinished stamp reads the mode again; a read that fails gives Enforce mode.
			Story.call(Forge.getDefaultBranch, {}),
			Story.succeed(Forge.getDefaultBranch, "main"),
			Story.call(Forge.readFile, { path: ".open-ship/approvals.yml" }),
			Story.succeed(Forge.readFile, OBSERVE_POLICY),
			Story.call(Forge.listMergeGroupPullRequests, {}),
			Story.fail(Forge.listMergeGroupPullRequests, unprocessable()),
			Story.call(Forge.findCheck, { externalId: STAMP_ID }),
			Story.succeed(Forge.findCheck, undefined),
			Story.call(
				Forge.createCheck,
				createdCheck({ externalId: STAMP_ID, conclusion: "failure", output: { title: "Approvals did not finish: 422 Unprocessable Entity" } }),
			),
			Story.succeed(Forge.createCheck, checkRun("failure")),
			Story.then(repo, new StampEnded({ run: STAMP, outcome: "failed", at: T0 })),
			Story.saga(StampMergeGroup, STAMP_KEY, { _tag: "Completed", result: undefined }),
		));

	it("stamps a merge group once for each delivery: a redelivered event starts nothing", () =>
		run(Story.given(repo, stampRequested), Story.when(requestStamp()), Story.then(repo)));
});

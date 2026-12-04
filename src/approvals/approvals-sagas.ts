// The Approvals evaluations and the Policy change Run as Domain sagas. A request for an evaluation goes to the
// `ApprovalsQueue` of its pull request. The `ApprovalsEvaluations` policy begins the evaluation of the oldest request
// when none runs, and starts the `EvaluateApprovals` saga for it. The saga runs the evaluation (the Approvals engine,
// through the `ApprovalsWork` port) and then ends it, and the policy begins the next one. A `max_age` that runs out
// later is a `RequestApprovals` scheduled for that time.
//
// A Policy change Run is the `PolicyChange` saga. It lists the open pull requests, sets the Check of each one to wait,
// and then requests the evaluation of each pull request, one at a time: it waits for each result (`DurableDeferred`
// `pr-<n>`, which the policy signals) before it requests the next.
import * as Domain from "@alchemy.run/domain";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Activity, DurableDeferred } from "effect/workflow";
import type { PullRequestRef, RepoRef } from "../forge/forge.ts";
import { type InstanceId, instanceOfKey, objectKey } from "../program/instance-id.ts";
import { legacyReader } from "../program/legacy-records.ts";
import { untilStopped } from "../program/saga-runs.ts";
import type { Json } from "../runs/workflow.ts";
import type { ApprovalsRequest, ApprovalsRequests } from "./approvals.ts";
import {
	ApprovalsEvaluated,
	ApprovalsQueue,
	ApprovalsRequested,
	type ApprovalsRequestEntry,
	ApprovalsRequestEntry as RequestEntry,
	type ApprovalsState,
	BeginEvaluation,
	EvaluationBegan,
	EvaluationOutcome,
	FinishEvaluation,
	INITIAL_APPROVALS,
	PullRequestApprovals,
	RecordApprovalsFact,
	RequestApprovals,
} from "./approvals-state.ts";
import { EndPolicyChange, PolicyChangeStarted, Repo, StartPolicyChange } from "../program/repo.ts";
import { type ApprovalsFacts, pullRequestKey } from "./records.ts";

/** What a Policy change Run works on (`PolicyChangeListing` of `policy-change.ts`). */
const PolicyChangeListing = Schema.Struct({
	branch: Schema.String,
	rooted: Schema.Boolean,
	pulls: Schema.Array(Schema.Struct({ number: Schema.Number, headSha: Schema.String })),
});

/**
 * The Approvals engine of each Instance, as the sagas call it. `evaluate` runs the evaluation of one request of the
 * queue of a pull request (`owner/repo#n`), and never fails: an error ends it as `failed`, after it wrote the
 * unfinished result. `listPolicyChange` gives what a Policy change Run of the Repo (`owner/repo`) works on; `null`
 * with Approvals off.
 */
export class ApprovalsWork extends Domain.ExternalSystem("ApprovalsWork", {
	evaluate: {
		args: { instance: Schema.String, pullRequest: Schema.String, request: RequestEntry },
		success: { outcome: EvaluationOutcome },
	},
	listPolicyChange: {
		args: { instance: Schema.String, repo: Schema.String },
		success: { listing: Schema.NullOr(PolicyChangeListing) },
	},
}) {}

/** The Approvals engine of an Instance, as `ApprovalsWork` needs it. */
export interface ApprovalsEngineOf {
	runEvaluation(ref: PullRequestRef, request: ApprovalsRequestEntry): Promise<EvaluationOutcome>;
	listPolicyChange(repo: RepoRef): Promise<{ branch: string; rooted: boolean; pulls: readonly { number: number; headSha: string }[] } | null>;
}

/** The Approvals engine of each Instance. The Instance program gives it from its Instance runtimes. */
export class ApprovalsEngines extends Context.Service<
	ApprovalsEngines,
	{ readonly of: (instance: InstanceId) => Effect.Effect<ApprovalsEngineOf, unknown> }
>()("open-ship/ApprovalsEngines") {}

/** The pull request of `owner/repo#n`. */
function refOf(pullRequest: string): PullRequestRef {
	const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(pullRequest);
	if (!match) throw new Error(`Not a pull request: ${pullRequest}`);
	return { repo: { owner: match[1]!, name: match[2]! }, number: Number(match[3]) };
}

/** The Repo of `owner/repo`. */
function repoOf(repo: string): RepoRef {
	const [owner = "", name = ""] = repo.split("/");
	return { owner, name };
}

export const ApprovalsWorkLive = ApprovalsWork.toLayer(
	Effect.gen(function* () {
		const engines = yield* ApprovalsEngines;
		return {
			evaluate: ({ instance, pullRequest, request }) =>
				Effect.gen(function* () {
					const engine = yield* engines.of(instance as InstanceId);
					const outcome = yield* Effect.promise(() => engine.runEvaluation(refOf(pullRequest), request).catch(() => "failed" as const));
					return { outcome };
				}).pipe(Effect.catch(() => Effect.succeed({ outcome: "failed" as const }))),
			listPolicyChange: ({ instance, repo }) =>
				Effect.gen(function* () {
					const engine = yield* engines.of(instance as InstanceId);
					return { listing: yield* Effect.tryPromise(() => engine.listPolicyChange(repoOf(repo))) };
				}).pipe(Effect.orDie),
		};
	}),
);

/** The result of the evaluation of pull request `number` that a Policy change Run waits for. */
export const evaluatedOf = (number: number) => DurableDeferred.make(`pr-${number}`, { success: EvaluationOutcome });

/** The evaluation of one request of the queue of a pull request. Its key is the Instance id and the Run name. */
export class EvaluateApprovals extends Domain.Saga("EvaluateApprovals", {
	key: Schema.String,
	input: { pullRequest: Schema.String, request: RequestEntry },
}) {}

export const EvaluateApprovalsLive = EvaluateApprovals.toLayer(
	Effect.gen(function* () {
		const work = yield* ApprovalsWork;
		const queues = yield* ApprovalsQueue;
		return Effect.fn(function* ({ key, pullRequest, request }) {
			const instance = instanceOfKey(pullRequest) ?? "";
			const outcome = yield* Activity.make({
				name: "evaluate",
				success: EvaluationOutcome,
				execute: untilStopped(
					Effect.map(work.evaluate({ instance, pullRequest: pullRequest.slice(instance.length + 1), request }), (r) => r.outcome),
				),
			});
			yield* Activity.make({
				name: "finish",
				// A stop of the host suspends this step too, so a boot sends the end of the evaluation again.
				execute: untilStopped(
					queues.send(new FinishEvaluation({ pullRequest, requestId: request.requestId, outcome }), { commandId: `${key}/finish` }).pipe(Effect.asVoid, Effect.orDie),
				),
			});
		});
	}),
);

/** One Policy change Run. Its key is the Instance id and the Run name (`owner/repo/policy-change/<delivery ID>`). */
export class PolicyChange extends Domain.Saga("PolicyChange", {
	key: Schema.String,
	input: { repo: Schema.String },
}) {}

export const PolicyChangeLive = PolicyChange.toLayer(
	Effect.gen(function* () {
		const work = yield* ApprovalsWork;
		const queues = yield* ApprovalsQueue;
		const repos = yield* Repo;
		return Effect.fn(function* ({ key, repo }) {
			const instance = (instanceOfKey(key) ?? "") as InstanceId;
			const run = key.slice(instance.length + 1);
			const { listing } = yield* Activity.make({
				name: "list",
				success: Schema.Struct({ listing: Schema.NullOr(PolicyChangeListing) }),
				execute: untilStopped(work.listPolicyChange({ instance, repo })),
			});
			if (listing !== null) {
				const { branch } = listing;
				/** Request an evaluation of a pull request of the listing, once. */
				const request = (pull: { readonly number: number; readonly headSha: string }, step: "wait" | "evaluate") => {
					const pr = `${repo}#${pull.number}`;
					const requestId = `${run}/${step}`;
					const cause =
						step === "wait" ? { type: "policy-wait" as const, run, branch } : { type: "policy-change" as const, run, branch, number: pull.number };
					return queues.send(
						new RequestApprovals({
							pullRequest: objectKey(instance, pr),
							request: { requestId, run: `${pr}/approvals/${pull.headSha}/${requestId}`, headSha: pull.headSha, cause },
						}),
						{ commandId: `${key}/${step}/${pull.number}` },
					);
				};
				// The waiting Check goes first on each pull request; then each one is evaluated, one at a time.
				if (listing.rooted) {
					yield* Activity.make({
						name: "wait",
						execute: Effect.forEach(listing.pulls, (pull) => request(pull, "wait"), { discard: true }).pipe(Effect.orDie),
					});
				}
				for (const pull of listing.pulls) {
					yield* Activity.make({ name: `evaluate/${pull.number}`, execute: Effect.asVoid(request(pull, "evaluate")).pipe(Effect.orDie) });
					yield* DurableDeferred.await(evaluatedOf(pull.number));
				}
			}
			yield* Activity.make({
				name: "end",
				execute: untilStopped(
					repos.send(new EndPolicyChange({ repo: objectKey(instance, repo), run }), { commandId: `${key}/end` }).pipe(Effect.asVoid, Effect.orDie),
				),
			});
		});
	}),
);

/** The saga key of the evaluation of `request` on the pull request aggregate `pullRequest`. */
function evaluationKey(pullRequest: string, request: ApprovalsRequestEntry): string {
	return objectKey((instanceOfKey(pullRequest) ?? "") as InstanceId, request.run);
}

/**
 * Begins the next evaluation of a pull request when a request comes or an evaluation ends, and starts the
 * `EvaluateApprovals` saga of each evaluation that begins. The result of an evaluation that a Policy change Run asked
 * for goes to that Run.
 */
export class ApprovalsEvaluations extends Domain.Policy("ApprovalsEvaluations", {
	from: ApprovalsQueue,
	on: [ApprovalsRequested, EvaluationBegan, ApprovalsEvaluated],
}) {}

export const ApprovalsEvaluationsLive = ApprovalsEvaluations.toLayer(
	Effect.gen(function* () {
		const queues = yield* ApprovalsQueue;
		const evaluations = yield* EvaluateApprovals;
		const changes = yield* PolicyChange;
		return ({ source, event }) =>
			Effect.gen(function* () {
				if (event._tag === "EvaluationBegan") {
					yield* evaluations.start(evaluationKey(source.id, event.request), { pullRequest: source.id, request: event.request });
					return;
				}
				const { cause } = event.request;
				if (event._tag === "ApprovalsEvaluated" && cause.type === "policy-change") {
					const instance = (instanceOfKey(source.id) ?? "") as InstanceId;
					yield* changes.get(objectKey(instance, cause.run)).signal(evaluatedOf(cause.number), event.outcome);
				}
				yield* queues.send(new BeginEvaluation({ pullRequest: source.id }));
			}).pipe(Effect.orDie);
	}),
);

/** Starts the `PolicyChange` saga of each Policy change Run that starts. */
export class PolicyChangeStart extends Domain.Policy("PolicyChangeStart", { from: Repo, on: [PolicyChangeStarted] }) {}

export const PolicyChangeStartLive = PolicyChangeStart.toLayer(
	Effect.gen(function* () {
		const changes = yield* PolicyChange;
		return ({ source, event }) => {
			const instance = (instanceOfKey(source.id) ?? "") as InstanceId;
			return Effect.asVoid(changes.start(objectKey(instance, event.run), { repo: source.id.slice(instance.length + 1) })).pipe(Effect.orDie);
		};
	}),
);

/** The policies and sagas of Approvals, for `OpenShip.layer`. They need `ApprovalsWork` and `HostStops`. */
export const approvalsHandlers = Layer.mergeAll(ApprovalsEvaluationsLive, PolicyChangeStartLive, EvaluateApprovalsLive, PolicyChangeLive);

type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;

/**
 * The requests of an Instance: an evaluation goes to the queue of its pull request, at once or, with a `wakeAt` in the
 * future, scheduled for that time. The command ID names the request, so a request that comes again (a redelivered
 * webhook, a saga step that runs twice) queues nothing new.
 */
export function approvalsRequests(options: {
	readonly instance: InstanceId;
	readonly queues: Context.Service.Shape<typeof ApprovalsQueue>;
	readonly repos: Context.Service.Shape<typeof Repo>;
	readonly run: RunPromise;
	readonly now: () => number;
}): ApprovalsRequests {
	const { instance, queues, repos, run, now } = options;
	return {
		async request(request: ApprovalsRequest) {
			const pr = pullRequestKey(request);
			const entry: ApprovalsRequestEntry = {
				requestId: request.deliveryId,
				run: `${pr}/approvals/${request.headSha}/${request.deliveryId}`,
				headSha: request.headSha,
				cause: { type: "event", ...(request.action && { action: request.action as never }) },
			};
			const command = new RequestApprovals({ pullRequest: objectKey(instance, pr), request: entry });
			if (request.wakeAt !== undefined && request.wakeAt > now()) {
				await run(queues.schedule(command, { at: DateTime.makeUnsafe(request.wakeAt), commandId: `wake/${pr}/${request.headSha}/${request.wakeAt}` }));
				return;
			}
			await run(queues.send(command, { commandId: `request/${pr}/${request.deliveryId}` }));
		},
		async policyChanged(request) {
			const repo = `${request.repo.owner}/${request.repo.name}`;
			const command = new StartPolicyChange({ repo: objectKey(instance, repo), run: `${repo}/policy-change/${request.deliveryId}` });
			await run(repos.send(command, { commandId: `policy-change/${request.deliveryId}` }));
		},
	};
}

/** The facts of Approvals of an Instance, on the `PullRequestApprovals` aggregate of each pull request. */
export function approvalsFacts(options: {
	readonly instance: InstanceId;
	readonly facts: Context.Service.Shape<typeof PullRequestApprovals>;
	readonly run: RunPromise;
}): ApprovalsFacts {
	const { instance, facts, run } = options;
	return {
		read: (ref) => run(facts.get(objectKey(instance, pullRequestKey(ref)))) as Promise<ApprovalsState>,
		async record(ref, fact) {
			await run(facts.send(new RecordApprovalsFact({ pullRequest: objectKey(instance, pullRequestKey(ref)), fact })));
		},
	};
}

/** The old record keys of the facts of Approvals: `owner/repo#n/<name>`, and `owner/repo#n/<name>/<sha>`. */
const OLD_KEY = /^([^/#\s]+\/[^/#\s]+#\d+)\/(?:(comment-approvals|vouched|finding-resolutions|withheld|evaluated)|(classifier-reruns|previous|held|classifier-runs)\/([^/]+))$/;

/** The value that the old record `key` would hold, from the facts of Approvals of its pull request. */
export function oldRecord(state: ApprovalsState, key: string): Json {
	const match = OLD_KEY.exec(key);
	if (!match) return null;
	const [, , name, perCommit, sha = ""] = match;
	const value = (() => {
		switch (name ?? perCommit) {
			case "comment-approvals":
				return Object.keys(state.commentApprovals).length > 0 ? state.commentApprovals : null;
			case "vouched":
				return state.vouched.length > 0 ? state.vouched : null;
			case "finding-resolutions":
				return Object.keys(state.resolutions).length > 0 ? state.resolutions : null;
			case "withheld":
				return state.withheld;
			case "evaluated":
				return state.evaluated;
			case "classifier-reruns":
				return state.reruns[sha] ?? null;
			case "previous":
				return state.previous[sha] ?? null;
			case "held":
				return state.held[sha] ?? null;
			case "classifier-runs":
				return state.classifierRuns[sha] ?? null;
			default:
				return null;
		}
	})();
	return structuredClone(value ?? null) as Json;
}

/** Answers the old record keys of the facts of Approvals (`recordOf`) from the `PullRequestApprovals` aggregate. */
export const approvalsLegacyReader = legacyReader(
	Effect.gen(function* () {
		const facts = yield* PullRequestApprovals;
		return {
			name: "approvals",
			answers: (key: string) => OLD_KEY.test(key),
			read: (instance: InstanceId, key: string) =>
				Effect.map(facts.get(objectKey(instance, OLD_KEY.exec(key)![1]!)), (state) => oldRecord(state ?? INITIAL_APPROVALS, key)),
		};
	}),
);

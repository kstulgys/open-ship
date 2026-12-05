// The Runs of the Repo aggregate, carried out: the Repo config check is a policy, and the Merge queue stamp is a saga.
// The Dispatcher starts each one with a command on the Repo (`RepoRunStarts`), with the delivery as the command id, so
// a redelivered webhook starts nothing. Each Run reads and writes the Forge through the Forge External System, and
// reports its end to the Repo, which feeds the Run list of the dashboard.
//
// A policy and a saga step can run twice. Each Forge write looks first for what an earlier attempt wrote: the check
// keeps one marked comment, and the stamp keeps one Check with its external ID.
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Domain from "@alchemy.run/domain";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Activity } from "effect/workflow";
import { createGoverningPolicies } from "../approvals/governing-policies.ts";
import { createMergeQueueStamp, type MergeGroupRequest } from "../approvals/merge-queue.ts";
import type { PolicyFile } from "../approvals/policy.ts";
import { stampExternalId } from "../approvals/outcome.ts";
import { Forge, ForgeFailed, forgeErrorOf, forgeFailed, forgeOf, type LocalForgeOps } from "../forge/forge.external.ts";
import type { Forge as ForgeApi, RepoRef } from "../forge/forge.ts";
import { checkRepoConfig, type RepoConfigCheckRequest, reportCheckFailure } from "../repo-config/config-check.ts";
import type { RepoConfigOptions } from "../repo-config/repo-config.ts";
import { errorText, ForgeAccessError, isTransientError } from "../shared/errors.ts";
import { retryStep, STEP_ATTEMPTS, STEP_RETRY_SCHEDULE, TransientStepError } from "./saga-runs.ts";
import { type InstanceId, instanceOfKey, objectKey } from "./instance-id.ts";
import { ConfigCheckRequested, EndConfigCheck, EndStamp, Repo, RepoId, repoId, type RepoRunOutcome, RequestConfigCheck, RequestStamp, StampRequested } from "./repo.ts";

/** What the Runs of the Repo read of the Instance config of an Instance. */
export interface RepoRunSetting {
	/** What the Instance config adds to the Repo config check, such as the names of its Sandbox environments. */
	readonly configCheck: RepoConfigOptions;
	/** Whether Approvals is on. With Approvals off, a stamp writes nothing. */
	readonly approvals: boolean;
	/** The Default Policy of the Instance config, which takes the place of a root Policy file. */
	readonly defaultPolicy: PolicyFile | undefined;
	readonly log: (message: string, error?: unknown) => void;
}

/** The settings of the Runs of the Repo for each Instance. The Instance program reads them from its Instance runtimes. */
export class RepoRunSettings extends Context.Service<RepoRunSettings, { readonly of: (instance: InstanceId) => Effect.Effect<RepoRunSetting, unknown> }>()(
	"open-ship/RepoRunSettings",
) {}

/** The Run name of the Repo config check of a head commit. */
export function configCheckRun(repo: RepoRef, number: number, headSha: string): string {
	return `${repo.owner}/${repo.name}#${number}/repo-config-check/${headSha}`;
}

/** The Run name of the Merge queue stamp of one `merge_group` delivery. */
export function stampRun(repo: RepoRef, headSha: string, deliveryId: string): string {
	return `${stampExternalId(repo, headSha)}/${deliveryId}`;
}

/** The Instance and the Repo of a Repo aggregate id; `undefined` for an id that names no Instance. */
function repoOf(id: string): { readonly instance: InstanceId; readonly repo: RepoRef } | undefined {
	const instance = instanceOfKey(id);
	if (instance === undefined) return undefined;
	const [owner = "", name = ""] = id.slice(instance.length + 1).split("/");
	return { instance, repo: { owner, name } };
}

/** The Runs of the Repo use no file or git op of the Forge. */
const noLocalOps: LocalForgeOps = {
	downloadCommit: () => Promise.reject(new Error("A Run of the Repo downloads no commit")),
	exportBranch: () => Promise.reject(new Error("A Run of the Repo exports no branch")),
	releaseBranch: () => Promise.reject(new Error("A Run of the Repo releases no branch")),
	pushCommits: () => Promise.reject(new Error("A Run of the Repo pushes no commit")),
};

/**
 * Run `work` again after a transient error (a 5xx, a 429 or a network failure), up to `STEP_ATTEMPTS` times in all,
 * with the waits of a saga step on the Effect clock. A policy has no workflow, so it uses `Effect.retry`.
 */
function withRetries<A>(work: () => Promise<A>): Effect.Effect<A, unknown> {
	return Effect.tryPromise({ try: work, catch: (error) => error }).pipe(
		Effect.retry({ schedule: STEP_RETRY_SCHEDULE, times: STEP_ATTEMPTS - 1, while: isTransientError }),
	);
}

/** The `Forge` of an Instance over the Forge External System `ops`. */
const forgeFor = (ops: Context.Service.Shape<typeof Forge>, instance: InstanceId): Effect.Effect<ForgeApi, never, RuntimeContext> =>
	forgeOf(instance, noLocalOps).pipe(Effect.provideService(Forge, ops));

/**
 * The Repo config check of a head commit. A Forge error after the retries ends it as failed, with a comment that says
 * why. Without access to the Forge, it ends as failed with no comment, and the next push checks again.
 */
export class RepoConfigCheck extends Domain.Policy("RepoConfigCheck", { from: Repo, on: [ConfigCheckRequested] }) {}

export const RepoConfigCheckLive = RepoConfigCheck.toLayer(
	Effect.gen(function* () {
		const repos = yield* Repo;
		const settings = yield* RepoRunSettings;
		const ops = yield* Forge;
		return ({ source, event }) =>
			Effect.gen(function* () {
				const found = repoOf(source.id);
				if (found === undefined) return;
				// A redelivered event of a check that ended checks nothing again.
				const state = yield* repos.get(source.id);
				if (state.configChecks[event.run]?.status !== "running") return;
				const setting = yield* settings.of(found.instance);
				const forge = yield* forgeFor(ops, found.instance);
				const pr = { repo: found.repo, number: event.pullRequest };
				const checked = yield* Effect.exit(withRetries(() => checkRepoConfig(forge, pr, event.headSha, setting.configCheck)));
				let outcome: RepoRunOutcome = "done";
				if (Exit.isFailure(checked)) {
					outcome = "failed";
					const error = Cause.squash(checked.cause);
					if (error instanceof ForgeAccessError) setting.log(`${error.message}. The Repo config check stopped; the next push starts it again.`);
					else {
						setting.log(`Run ${event.run}: the Repo config check failed`, error);
						yield* Effect.tryPromise({ try: () => reportCheckFailure(forge, pr, event.headSha, error), catch: (failure) => failure }).pipe(
							Effect.catch((failure) => Effect.sync(() => setting.log(`Run ${event.run}: the comment that the check did not finish failed`, failure))),
						);
					}
				}
				yield* repos.send(new EndConfigCheck({ repo: source.id, run: event.run, outcome }), { commandId: `${event.run}/end` });
			}).pipe(Effect.orDie);
	}),
);

/**
 * The Merge queue stamp of one `merge_group` delivery. Activity `stamp` posts it; when a Forge error stops it, activity
 * `fail` posts a stamp that did not finish. Activity `end` reports the outcome to the Repo.
 */
export class StampMergeGroup extends Domain.Saga("StampMergeGroup", {
	key: Schema.String,
	input: { repo: RepoId, run: Schema.String, headSha: Schema.String, headRef: Schema.String, baseRef: Schema.String },
}) {}

export const StampMergeGroupLive = StampMergeGroup.toLayer(
	Effect.gen(function* () {
		const repos = yield* Repo;
		const settings = yield* RepoRunSettings;
		const ops = yield* Forge;
		/** The settings of the Instance and its stamp engine. */
		const engineOf = (instance: InstanceId) =>
			Effect.gen(function* () {
				const setting = yield* Effect.orDie(settings.of(instance));
				const forge = yield* forgeFor(ops, instance);
				return { setting, stamp: createMergeQueueStamp(forge, createGoverningPolicies(forge, setting.defaultPolicy)) };
			});
		return Effect.fn(function* ({ repo: id, run, headSha, headRef, baseRef }) {
			const found = repoOf(id);
			if (found === undefined) return;
			const { instance, repo } = found;
			const group = { headSha, headRef, baseRef };
			const outcome = yield* retryStep("stamp", (attempt) =>
				Activity.make({
					name: "stamp",
					error: Schema.Union([ForgeFailed, TransientStepError]),
					execute: Effect.gen(function* () {
						const { setting, stamp } = yield* engineOf(instance);
						if (!setting.approvals) return;
						yield* Effect.tryPromise({ try: () => stamp.stamp(repo, group), catch: (error) => error }).pipe(
							Effect.mapError((error) => (!attempt.last && isTransientError(error) ? new TransientStepError({ message: errorText(error) }) : forgeFailed(error))),
						);
					}),
				}),
			).pipe(
				Effect.as<RepoRunOutcome>("done"),
				Effect.catchTag("ForgeFailed", (failed) =>
					Activity.make({
						name: "fail",
						execute: Effect.gen(function* () {
							const { setting, stamp } = yield* engineOf(instance);
							const error = forgeErrorOf(failed);
							// Without access to the Forge, no stamp can be written: the next merge group starts a new one.
							if (error instanceof ForgeAccessError) return setting.log(`${error.message}. The Merge queue stamp stopped.`);
							setting.log(`Run ${run}: the Merge queue stamp failed`, error);
							yield* Effect.tryPromise({ try: () => stamp.fail(repo, group, error), catch: (failure) => failure }).pipe(
								Effect.catch((failure) => Effect.sync(() => setting.log(`Run ${run}: the stamp that did not finish failed`, failure))),
							);
						}),
					}).pipe(Effect.as<RepoRunOutcome>("failed")),
				),
			);
			yield* Activity.make({
				name: "end",
				execute: repos.send(new EndStamp({ repo: id, run, outcome }), { commandId: `${run}/end` }).pipe(Effect.asVoid, Effect.orDie),
			});
		});
	}),
);

/** Start the stamp saga of each stamp that the Repo records. The saga key is the Run name under the Instance id. */
export class MergeQueueStamps extends Domain.Policy("MergeQueueStamps", { from: Repo, on: [StampRequested] }) {}

export const MergeQueueStampsLive = MergeQueueStamps.toLayer(
	Effect.gen(function* () {
		const stamps = yield* StampMergeGroup;
		return ({ source, event }) =>
			Effect.gen(function* () {
				const found = repoOf(source.id);
				if (found === undefined) return;
				const { run, headSha, headRef, baseRef } = event;
				yield* stamps.start(objectKey(found.instance, run), { repo: source.id, run, headSha, headRef, baseRef });
			}).pipe(Effect.orDie);
	}),
);

/** The policies and the saga of the Runs of the Repo. They need `RepoRunSettings` and the Forge External System. */
export const repoRunHandlers = Layer.mergeAll(RepoConfigCheckLive, MergeQueueStampsLive, StampMergeGroupLive);

/** How the Dispatcher starts the Runs of the Repo: one command on the Repo, with the delivery in the command id. */
export class RepoRunStarts extends Context.Service<
	RepoRunStarts,
	{
		readonly checkRepoConfig: (instance: InstanceId, request: RepoConfigCheckRequest) => Promise<void>;
		readonly stampMergeGroup: (instance: InstanceId, request: MergeGroupRequest) => Promise<void>;
	}
>()("open-ship/RepoRunStarts") {}

export const repoRunStartsLive = Layer.effect(
	RepoRunStarts,
	Effect.gen(function* () {
		const repos = yield* Repo;
		const context = yield* Effect.context<never>();
		const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.runPromiseWith(context)(Effect.asVoid(effect) as Effect.Effect<void, E>);
		return {
			checkRepoConfig: (instance, { repo, number, headSha, deliveryId }) =>
				run(
					repos.send(new RequestConfigCheck({ repo: repoId(instance, repo), run: configCheckRun(repo, number, headSha), pullRequest: number, headSha }), {
						commandId: `${deliveryId}/repo-config-check`,
					}),
				),
			stampMergeGroup: (instance, { repo, group, deliveryId }) =>
				run(
					repos.send(new RequestStamp({ repo: repoId(instance, repo), run: stampRun(repo, group.headSha, deliveryId), ...group }), {
						commandId: `${deliveryId}/merge-queue-stamp`,
					}),
				),
		};
	}),
);

// The Review on the Instance program. A pull request event or a Command reaches the Dispatcher, which starts a Review
// Run on the pull request aggregate, and the RunSteps policy carries the Run out with the Review agents. Approvals, the
// Steward and the Spend ledger are not on the Instance program yet: their Dispatcher targets start nothing here.
import { join } from "node:path";
import * as AI from "@alchemy.run/ai";
import * as Domain from "@alchemy.run/domain";
import type * as Pi from "@alchemy.run/pi";
import type { Provider } from "@earendil-works/pi-ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createDispatcher, type Dispatcher } from "../dispatcher/dispatcher.ts";
import type { Json, Workflow } from "../durable/durable.ts";
import { type Forge, type PullRequestRef, repoFullName } from "../forge/forge.ts";
import { createGitHubForge } from "../forge/github.ts";
import { type InstanceConfig, repoConfigOptions } from "../instance-config/instance-config.ts";
import { createInstanceModels, type InstanceModels } from "../models/models.ts";
import { repoConfigLoader } from "../repo-config/repo-config.ts";
import { createReviewEngine, type ReviewEngine } from "../review/review.ts";
import { createReviewStart } from "../review/start.ts";
import { errorText, ForgeAccessError } from "../shared/errors.ts";
import { InstanceConfigSource } from "./config-source.ts";
import { Deliveries } from "./deliveries.ts";
import type { InstanceId } from "./instance-id.ts";
import { PullRequest } from "./pull-request.ts";
import { ModelsOf, ReviewAgentsLive, reviewProcesses } from "./review-agents.ts";
import { RunInstances, runHost, RunSteps, RunStepsLive } from "./runs.ts";

/** What the Instance program takes from where it runs: the Forge of an Instance, extra model providers, and its log. */
export class ProgramOptions extends Context.Service<
	ProgramOptions,
	{
		readonly forge: (instance: InstanceId, config: InstanceConfig) => Forge;
		/** Model providers to add to the built-in ones. Tests give scripted models here. */
		readonly extraProviders?: readonly Provider[];
		/** The time that Runs record, such as when a Review answered. Default: the system clock. Tests give their clock. */
		readonly now?: () => number;
		readonly log: (message: string, error?: unknown) => void;
	}
>()("open-ship/ProgramOptions") {}

/** The options of a real Instance: GitHub as the Forge, with its git mirror in the data folder. */
export const githubProgramOptions = (log: (message: string, error?: unknown) => void): Layer.Layer<ProgramOptions> =>
	Layer.succeed(ProgramOptions, {
		forge: (_instance, config) =>
			createGitHubForge(config.github, { gitDir: join(config.dataDir, "forge-git"), tempDir: join(config.dataDir, "tmp"), log: (message) => log(message) }),
		log,
	});

/** One Instance as the program runs it: its config, Forge, models and Review engine. */
interface InstanceRuntime {
	readonly config: InstanceConfig;
	readonly forge: Forge;
	readonly models: InstanceModels;
	readonly review: ReviewEngine;
	readonly workflows: ReadonlyMap<string, Workflow<any, any>>;
	readonly now: () => number;
	readonly log: (message: string, error?: unknown) => void;
}

/** The Instance runtimes, built once for each Instance from its Instance config. */
export class InstanceRuntimes extends Context.Service<
	InstanceRuntimes,
	{ readonly of: (instance: InstanceId) => Effect.Effect<InstanceRuntime, unknown> }
>()("open-ship/InstanceRuntimes") {}

const instanceRuntimesLive = Layer.effect(
	InstanceRuntimes,
	Effect.gen(function* () {
		const source = yield* InstanceConfigSource;
		const options = yield* ProgramOptions;
		const built = new Map<InstanceId, Promise<InstanceRuntime>>();
		const build = async (instance: InstanceId, config: InstanceConfig): Promise<InstanceRuntime> => {
			const models = await createInstanceModels(config, { ...(options.extraProviders && { extraProviders: options.extraProviders }) });
			const forge = options.forge(instance, config);
			const review = createReviewEngine(forge, {
				checkoutDir: join(config.dataDir, "checkouts"),
				level: config.review.level,
				roles: new Set(config.modelRoles.keys()),
			});
			const workflows = new Map(review.workflows.map((w) => [w.name, w]));
			return { config, forge, models, review, workflows, now: options.now ?? Date.now, log: options.log };
		};
		return {
			of: (instance) =>
				Effect.gen(function* () {
					const loaded = yield* source.load(instance);
					if (loaded.kind !== "ready") return yield* Effect.fail(new Error(`The Instance ${instance} waits for setup`));
					let runtime = built.get(instance);
					if (runtime === undefined) {
						runtime = build(instance, loaded.config);
						built.set(instance, runtime);
					}
					return yield* Effect.tryPromise(() => runtime);
				}),
		};
	}),
);

const modelsOfLive = Layer.effect(
	ModelsOf,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		return { of: (instance: InstanceId) => Effect.map(runtimes.of(instance), (runtime) => runtime.models) };
	}),
);

const runInstancesLive = Layer.effect(
	RunInstances,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		return { of: runtimes.of };
	}),
);

/** The Domain model of the Instance program: the pull request aggregate, and the policy that carries out its Runs. */
export class OpenShip extends Domain.Model("OpenShip", { aggregates: [PullRequest], policies: [RunSteps] }) {}

/** The record that holds the `@open-ship review always` subscription of a pull request: the login of the commenter. */
function subscriptionKey(pr: PullRequestRef): string {
	return `${repoFullName(pr.repo)}#${pr.number}/review-subscription`;
}

/** Reads the records of the Review Runs of an Instance. Tests read what a Review wrote with it. */
export class RunRecords extends Context.Service<
	RunRecords,
	{ readonly read: (instance: InstanceId, key: string) => Effect.Effect<Json, unknown> }
>()("open-ship/RunRecords") {}

/** The Deliveries of the Instance program: each checked webhook goes to the Dispatcher of its Instance. */
const reviewDeliveries = Layer.effect(
	Deliveries,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		const prs = yield* PullRequest;
		const context = yield* Effect.context<never>();
		const run = <A>(effect: Effect.Effect<A, unknown, any>) => Effect.runPromiseWith(context)(effect as Effect.Effect<A, unknown>);
		const dispatchers = new Map<InstanceId, Dispatcher>();
		const dispatcherOf = (instance: InstanceId, runtime: InstanceRuntime): Dispatcher => {
			const found = dispatchers.get(instance);
			if (found) return found;
			const { config, forge, models, review, log } = runtime;
			const host = runHost({ instance, prs, models, run });
			const repoConfigOf = repoConfigLoader(forge, config.repoDefaults, repoConfigOptions(config.sandbox));
			const reviewStart = createReviewStart({
				forge,
				repoConfigOf,
				review,
				runtime: async () => host,
				reviewOn: config.agents.review,
				tips: config.tips,
				triggerPhrase: config.triggerPhrase,
				reviewLevel: config.review.level,
				async reviewSubscription(pr) {
					// The record holds the login of the commenter; `true` is a subscription from before the Payer existed.
					const value = await host.readRecord(subscriptionKey(pr));
					if (typeof value === "string") return { payer: value };
					return value === true ? {} : undefined;
				},
			});
			const dispatcher = createDispatcher({
				repos: config.repos,
				repoConfigOf,
				agents: config.agents,
				triggerPhrase: config.triggerPhrase,
				forge,
				reviewStart,
				log: (message) => log(message),
				targets: {
					checkRepoConfig: async () => undefined,
					evaluateApprovals: async () => undefined,
					stampMergeGroup: async () => undefined,
					policyChanged: async () => undefined,
					setReviewSubscription: (pr, payer) => host.writeRecord(subscriptionKey(pr), payer ?? false),
					startSteward: async () => "refused",
					signalSteward: async () => "no-run",
				},
			});
			dispatchers.set(instance, dispatcher);
			return dispatcher;
		};
		return {
			deliver: (instance, delivery) =>
				Effect.gen(function* () {
					const runtime = yield* runtimes.of(instance);
					yield* Effect.promise(() =>
						dispatcherOf(instance, runtime)
							.dispatch(delivery)
							.catch((error: unknown) => {
								// A later delivery or event starts the work again.
								if (error instanceof ForgeAccessError) runtime.log(`${error.message}. Open Ship did not act on this delivery.`);
								else runtime.log(`Delivery ${delivery.deliveryId} failed: ${errorText(error)}`, error);
							}),
					);
				}).pipe(Effect.catchCause((cause) => Effect.sync(() => console.error(`Delivery for ${instance} failed`, cause)))),
		};
	}),
);

const runRecordsLive = Layer.effect(
	RunRecords,
	Effect.gen(function* () {
		const prs = yield* PullRequest;
		const context = yield* Effect.context<never>();
		const run = <A>(effect: Effect.Effect<A, unknown, any>) => Effect.runPromiseWith(context)(effect as Effect.Effect<A, unknown>);
		return {
			read: (instance, key) =>
				Effect.gen(function* () {
					const runtime = yield* (yield* InstanceRuntimes).of(instance);
					return yield* Effect.tryPromise(() => runHost({ instance, prs, models: runtime.models, run }).readRecord(key));
				}).pipe(Effect.provideContext(context as Context.Context<any>)),
		};
	}),
);

/**
 * The Review on the Instance program, with Pi storage from `storage`. It needs the hosts: a Domain platform, an object
 * host for the agent sessions, and the runtime context, as the in-memory hosts of the tests or Rivet give them.
 */
export function reviewProgram(storage: Layer.Layer<Pi.Storage>) {
	const agents = ReviewAgentsLive.pipe(Layer.provide(AI.layerObjects(reviewProcesses(storage))));
	const domain = OpenShip.layer(RunStepsLive);
	return Layer.mergeAll(reviewDeliveries, runRecordsLive).pipe(
		Layer.provideMerge(domain),
		Layer.provide(Layer.mergeAll(agents, runInstancesLive)),
		Layer.provide(modelsOfLive),
		Layer.provideMerge(instanceRuntimesLive),
	);
}

// The Review and Approvals on the Instance program. A pull request event or a Command reaches the Dispatcher, which
// starts a Run on the pull request aggregate: a Review, an Approvals evaluation, a Classifier run or a Repo config
// check. A Policy change Run and a Merge queue stamp start on the aggregate of their Repo. The RunSteps policy carries
// each Run out, with the agent sessions for the Review and the Classifiers. The Instance aggregate keeps the Spend and
// the Personal sign-ins, and the Spend limits apply as in the old runtime. The Steward is not on the Instance program
// yet: its Dispatcher targets start nothing here.
import { join } from "node:path";
import * as AI from "@alchemy.run/ai";
import * as Domain from "@alchemy.run/domain";
import type * as Pi from "@alchemy.run/pi";
import type { Provider } from "@earendil-works/pi-ai";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createDispatcher, type Dispatcher } from "../dispatcher/dispatcher.ts";
import type { DurableRuntime, Json, Workflow } from "../durable/durable.ts";
import { type Forge, type PullRequestRef, repoFullName } from "../forge/forge.ts";
import { createGitHubForge } from "../forge/github.ts";
import { type InstanceConfig, repoConfigCheckOptions, repoConfigOptions } from "../instance-config/instance-config.ts";
import { createInstanceModels, INSTANCE_PAYS, type InstanceModels, type PaidBy } from "../models/models.ts";
import { PersonalSignInRecords } from "../models/personal-sign-ins.ts";
import { repoConfigLoader } from "../repo-config/repo-config.ts";
import { createReviewEngine, type ReviewEngine } from "../review/review.ts";
import { createReviewStart, type ReviewStart } from "../review/start.ts";
import { createApprovalsEngine } from "../approvals/approvals.ts";
import { createClassifierEngine } from "../approvals/classifiers.ts";
import { createRepoConfigCheck } from "../repo-config/config-check.ts";
import type { HostTool } from "../durable/workspace.ts";
import { errorText, ForgeAccessError } from "../shared/errors.ts";
import { InstanceConfigSource } from "./config-source.ts";
import { Deliveries } from "./deliveries.ts";
import { InstanceAggregate } from "./instance-aggregate.ts";
import { type InstanceId, instanceOfKey } from "./instance-id.ts";
import { type InstanceSpend, instanceSpend, signInRecords } from "./instance-store.ts";
import { PullRequest, runOwnerOf } from "./pull-request.ts";
import { type AgentAsked, agentAskedKey, HostToolRunner, ReviewAgentsLive, RunModels, reviewProcesses } from "./review-agents.ts";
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
		/** The time that sets the month of each Spend entry. Default: the system clock. */
		readonly spendNow?: () => Date;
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

/**
 * One Instance as the program runs it: its config, Forge, models, Spend, its engines (Review, Approvals, Classifiers,
 * Repo config check) and the Run host that they start Runs on.
 */
interface InstanceRuntime {
	readonly config: InstanceConfig;
	readonly forge: Forge;
	readonly models: InstanceModels;
	readonly spend: InstanceSpend;
	readonly mySignInUrl: string;
	readonly review: ReviewEngine;
	readonly reviewStart: ReviewStart;
	readonly approvals: ApprovalsEngine;
	readonly configCheck: RepoConfigCheck;
	readonly host: DurableRuntime;
	/** The host tools that agents of this Instance may call, by name. */
	readonly hostTools: ReadonlyMap<string, HostTool>;
	readonly workflows: ReadonlyMap<string, Workflow<any, any>>;
	readonly now: () => number;
	readonly log: (message: string, error?: unknown) => void;
}

/** The Instance runtimes, built once for each Instance from its Instance config. */
export class InstanceRuntimes extends Context.Service<
	InstanceRuntimes,
	{ readonly of: (instance: InstanceId) => Effect.Effect<InstanceRuntime, unknown> }
>()("open-ship/InstanceRuntimes") {}

type PullRequests = Context.Service.Shape<typeof PullRequest>;
type ApprovalsEngine = ReturnType<typeof createApprovalsEngine>;
type RepoConfigCheck = ReturnType<typeof createRepoConfigCheck>;
type Instances = Context.Service.Shape<typeof InstanceAggregate>;

/** The aggregates of the Domain model, and a way to run their commands. */
interface DomainClients {
	readonly prs: PullRequests;
	readonly instances: Instances;
	readonly run: <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;
}

/**
 * The aggregates of the Domain model, for the services that the Domain model needs itself: the Run steps need the
 * Instance runtimes, and an Instance runtime keeps its Spend and Personal sign-ins in the Instance aggregate. These
 * services are built before the Domain model and call it only later, so they wait here until it is built.
 */
export class LateDomain extends Context.Service<
	LateDomain,
	{ readonly clients: Promise<DomainClients>; readonly bind: (clients: DomainClients) => void }
>()("open-ship/LateDomain") {}

const lateDomainLive = Layer.sync(LateDomain, () => {
	let bind!: (clients: DomainClients) => void;
	const clients = new Promise<DomainClients>((resolve) => {
		bind = resolve;
	});
	return { clients, bind };
});

/** Gives the late services the aggregates, once the Domain model is built. */
const bindDomain = Layer.effectDiscard(
	Effect.gen(function* () {
		const late = yield* LateDomain;
		const prs = yield* PullRequest;
		const instances = yield* InstanceAggregate;
		const context = yield* Effect.context<never>();
		late.bind({ prs, instances, run: (effect) => Effect.runPromiseWith(context)(effect as Effect.Effect<never, unknown>) });
	}),
);

const instanceRuntimesLive = Layer.effect(
	InstanceRuntimes,
	Effect.gen(function* () {
		const source = yield* InstanceConfigSource;
		const options = yield* ProgramOptions;
		const late = yield* LateDomain;
		const built = new Map<InstanceId, Promise<InstanceRuntime>>();
		const build = async (instance: InstanceId, config: InstanceConfig): Promise<InstanceRuntime> => {
			const { prs, instances, run } = await late.clients;
			const models = await createInstanceModels(config, {
				...(options.extraProviders && { extraProviders: options.extraProviders }),
				personalSignIns: (secret) => new PersonalSignInRecords(signInRecords({ instance, instances, run }), secret),
			});
			const forge = options.forge(instance, config);
			const repoConfigOf = repoConfigLoader(forge, config.repoDefaults, repoConfigOptions(config.sandbox));
			const spend = instanceSpend({
				instance,
				instances,
				run,
				now: options.spendNow ?? (() => new Date()),
				instanceLimit: config.spendLimit,
				async repoLimits(repo, ref) {
					const [owner = "", name = ""] = repo.split("/");
					const loaded = await repoConfigOf({ owner, name }, ref);
					return loaded.kind === "ok" ? loaded.config.spendLimits : undefined;
				},
			});
			const host = runHost({ instance, prs, models, run });
			// The engines call each other through these callbacks, as in `startInstance` of the old runtime.
			const review = createReviewEngine(forge, {
				checkoutDir: join(config.dataDir, "checkouts"),
				level: config.review.level,
				roles: new Set(config.modelRoles.keys()),
				// A finished Review can change the result of `open-ship/code_review`, so the Policy is evaluated again, unless the
				// Instance config turns Approvals off.
				onDone: async (pr, headSha, runName) => (config.agents.approvals ? approvals.afterReview(host, pr, headSha, runName) : undefined),
				onReviewed: (runName, repo, level) => spend.recordReview(runName, repo, level),
				// The Steward is not on the Instance program yet (ticket 06): no session runs to wake.
				onImportantFindings: async () => undefined,
			});
			const reviewStart = createReviewStart({
				forge,
				repoConfigOf,
				review,
				runtime: async () => host,
				spend: spend.guard,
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
			const classifiers = createClassifierEngine(forge, {
				checkoutDir: join(config.dataDir, "checkouts"),
				roles: new Set(config.modelRoles.keys()),
				// A stored Classifier result can change the Approvals Check, so the Policy is evaluated again.
				onDone: async (pr, headSha, runName) => (config.agents.approvals ? approvals.afterClassifier(host, pr, headSha, runName) : undefined),
			});
			const approvals = createApprovalsEngine(forge, {
				on: config.agents.approvals,
				defaultPolicy: config.defaultPolicy,
				evaluate: (request) => approvals.start(host, request),
				// The Steward is not on the Instance program yet (ticket 06): no session runs to wake.
				wakeSteward: async () => undefined,
				// A custom Classifier runs on the Approvals Spend limit; at the limit it has no result.
				async startClassifier(request) {
					const loaded = await repoConfigOf(request.pr.repo, request.baseRef);
					const limits = loaded.kind === "ok" ? loaded.config.spendLimits : undefined;
					const account = { agent: "approvals" as const, repo: repoFullName(request.pr.repo), pullRequest: request.pr.number, baseRef: request.baseRef };
					const started = await classifiers.start(host, request, async () => (await spend.guard.check(account, limits)) !== undefined);
					return started !== "spend-stopped";
				},
				reviewStart,
			});
			const configCheck = createRepoConfigCheck(forge, repoConfigCheckOptions(config.sandbox));
			const workflows = new Map(
				[...review.workflows, ...approvals.workflows, ...classifiers.workflows, ...configCheck.workflows].map((w) => [w.name, w as Workflow<any, any>]),
			);
			return {
				config,
				forge,
				models,
				spend,
				mySignInUrl: `${config.dashboard?.publicUrl ?? ""}/me/sign-in`,
				review,
				reviewStart,
				approvals,
				configCheck,
				host,
				hostTools: new Map(classifiers.tools.map((tool) => [tool.name, tool])),
				workflows,
				now: options.now ?? Date.now,
				log: options.log,
			};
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
						// A runtime that did not build is built again at the next call.
						runtime.catch(() => built.delete(instance));
					}
					const ready = runtime;
					return yield* Effect.tryPromise({ try: () => ready, catch: (error) => error });
				}),
		};
	}),
);

/** The Run of a session key `<Instance id>/<Run name>/<agent key>`: the Run whose name is the longest start of it. */
function runOfSession(runs: Readonly<Record<string, { readonly workflow: string; readonly input: unknown; readonly paidBy: unknown }>>, rest: string) {
	let found: string | undefined;
	for (const name of Object.keys(runs)) {
		if (rest.startsWith(`${name}/`) && (found === undefined || name.length > found.length)) found = name;
	}
	return found === undefined ? undefined : { name: found, ...runs[found]! };
}

const runModelsLive = Layer.effect(
	RunModels,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		const late = yield* LateDomain;
		return {
			of: (key: string) =>
				Effect.gen(function* () {
					const instance = instanceOfKey(key);
					if (instance === undefined) return yield* Effect.fail(new Error(`The session ${key} belongs to no Instance`));
					const runtime = yield* runtimes.of(instance);
					const rest = key.slice(instance.length + 1);
					const pullRequest = runOwnerOf(instance, rest);
					const { prs, run } = yield* Effect.promise(() => late.clients);
					const state = pullRequest === undefined ? undefined : yield* Effect.tryPromise(() => run(prs.get(pullRequest)));
					const found = state === undefined ? undefined : runOfSession(state.runs, rest);
					const paidBy = (found?.paidBy as PaidBy | null | undefined) ?? INSTANCE_PAYS;
					const workflow = found === undefined ? undefined : runtime.workflows.get(found.workflow);
					const account = workflow?.spend?.account(found!.input as never);
					const limited = Boolean(workflow?.spend && runtime.models.instanceMayPay(paidBy, workflow.spend.roles(found!.input as never)));
					const asked = (state?.records[agentAskedKey(rest)] ?? {}) as AgentAsked;
					return {
						asked,
						model: (role) => runtime.models.role(role, paidBy),
						complete: (model, context) => {
							const found = runtime.models.collection.getModel(model.provider, model.modelId);
							if (!found) return Promise.reject(new Error(`provider ${model.provider} has no model ${model.modelId}`));
							return runtime.models.collection.complete(found, context as never);
						},
						async recorded() {
							const usage = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: number }>();
							for (const row of (await runtime.spend.read()).rows(rest)) {
								usage.set(`${row.provider}/${row.model}`, { ...row, cost: row.cost ?? 0 });
							}
							return usage;
						},
						async record(role, provider, modelId, usage) {
							if (found === undefined || account === undefined) return;
							const model = runtime.models.role(role, paidBy);
							await runtime.spend.record({
								key: rest,
								runName: found.name,
								account,
								provider,
								model: modelId,
								tokens: usage,
								cost: model.subscription ? null : usage.cost,
								payer: model.paidBy.type === "personal" ? model.paidBy.login : null,
							});
						},
						reached: async () => (limited && account ? runtime.spend.guard.check(account) : undefined),
					};
				}),
		};
	}),
);

/** Runs the host tools of each Instance for its agent sessions, with the records of the Instance's aggregates. */
const hostToolRunnerLive = Layer.effect(
	HostToolRunner,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		return {
			run: (instance, name, args, scope) =>
				Effect.gen(function* () {
					const runtime = yield* runtimes.of(instance as InstanceId).pipe(Effect.orDie);
					const tool = runtime.hostTools.get(name);
					if (tool === undefined) return yield* Effect.fail(new Error(`The Instance has no tool ${name}`));
					const { host } = runtime;
					return yield* Effect.tryPromise({
						try: () =>
							tool.execute(args as never, {
								scope: scope as Json,
								environment: null,
								update: () => Promise.reject(new Error("A host tool of the Instance program cannot change its scope yet")),
								readRecord: (key) => host.readRecord(key),
								async updateRecord(key, change) {
									const value = change(await host.readRecord(key));
									await host.writeRecord(key, value);
									return value;
								},
							}),
						catch: (error) => (error instanceof Error ? error : new Error(String(error))),
					});
				}),
		};
	}),
);

const runInstancesLive = Layer.effect(
	RunInstances,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		return { of: (instance) => Effect.map(runtimes.of(instance), (runtime) => ({ ...runtime, spend: runtime.spend.guard })) };
	}),
);

/** The Domain model of the Instance program: the pull request aggregate, and the policy that carries out its Runs. */
export class OpenShip extends Domain.Model("OpenShip", { aggregates: [PullRequest, InstanceAggregate], policies: [RunSteps] }) {}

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
		const dispatchers = new Map<InstanceId, Dispatcher>();
		const dispatcherOf = (instance: InstanceId, runtime: InstanceRuntime): Dispatcher => {
			const found = dispatchers.get(instance);
			if (found) return found;
			const { config, forge, reviewStart, approvals, configCheck, host, log } = runtime;
			const repoConfigOf = repoConfigLoader(forge, config.repoDefaults, repoConfigOptions(config.sandbox));
			const dispatcher = createDispatcher({
				repos: config.repos,
				repoConfigOf,
				agents: config.agents,
				triggerPhrase: config.triggerPhrase,
				forge,
				reviewStart,
				log: (message) => log(message),
				targets: {
					checkRepoConfig: (request) => configCheck.start(host, request),
					evaluateApprovals: (request) => approvals.start(host, request),
					stampMergeGroup: (request) => approvals.stampMergeGroup(host, request),
					policyChanged: (request) => approvals.policyChanged(host, request),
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
 * Builds the runtime of each Instance that the config source names for the start, so that a Model role with an unknown
 * provider or model stops the start with the `InstanceConfigError` of the old runtime.
 */
const startInstances = Layer.effectDiscard(
	Effect.gen(function* () {
		const source = yield* InstanceConfigSource;
		const runtimes = yield* InstanceRuntimes;
		for (const instance of source.startup ?? []) yield* runtimes.of(instance);
	}),
);

/**
 * The Review on the Instance program, with Pi storage from `storage`. It needs the hosts: a Domain platform, an object
 * host for the agent sessions, and the runtime context, as the in-memory hosts of the tests or Rivet give them.
 */
export function reviewProgram(storage: Layer.Layer<Pi.Storage>) {
	const agents = ReviewAgentsLive.pipe(Layer.provide(AI.layerObjects(reviewProcesses(storage))));
	const domain = OpenShip.layer(RunStepsLive);
	const program = Layer.mergeAll(reviewDeliveries, runRecordsLive, bindDomain).pipe(
		Layer.provideMerge(domain),
		Layer.provide(Layer.mergeAll(agents, runInstancesLive)),
		Layer.provide(Layer.mergeAll(runModelsLive, hostToolRunnerLive)),
		Layer.provideMerge(instanceRuntimesLive),
		Layer.provideMerge(lateDomainLive),
	);
	return startInstances.pipe(Layer.provideMerge(program));
}

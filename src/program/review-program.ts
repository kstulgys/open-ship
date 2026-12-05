// The Review, Approvals and the Steward on the Instance program. A pull request event or a Command reaches the
// Dispatcher, which starts a Run: a Review, an Approvals evaluation or a Steward session. Each Run kind is an aggregate
// with policies and sagas (ADR 0011). A Review Run is the `ReviewRunSaga` on its `ReviewRun` aggregate. An Approvals
// evaluation runs on the queue of its pull request, and starts the Classifier runs that it reads, each on its
// `ClassifierRun` aggregate with the `RunClassifier` saga. A Policy change Run starts on the aggregate of its Repo. The
// Repo aggregate holds the Repo config checks and the Merge queue stamps, which a policy and a saga carry out
// (`repo-runs.ts`). A Steward session is the `StewardSession` aggregate with short sagas for its steps. The agents of a
// Run are AI sessions. A Steward round reaches its Sandbox through the `AI.Sandboxes` Layer of the Sandbox backend of its
// Instance. The Instance aggregate keeps the Spend and the Personal sign-ins, and the Spend limits of the Instance config
// apply.
import { join } from "node:path";
import * as AI from "@alchemy.run/ai";
import * as Domain from "@alchemy.run/domain";
import { Sandboxes } from "@alchemy.run/ai/Sandbox";
import type * as Pi from "@alchemy.run/pi";
import type { Provider } from "@earendil-works/pi-ai";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createDispatcher, type Dispatcher } from "../dispatcher/dispatcher.ts";
import type { Clock } from "../shared/clock.ts";
import type { Json } from "../shared/json.ts";
import { type Forge, type ForgeSignIn, type PullRequestRef, repoFullName } from "../forge/forge.ts";
import { Forge as ForgeOps, forgeOf } from "../forge/forge.external.ts";
import { type InstanceConfig, mappedRole, type ModelRoleName, repoConfigOptions } from "../instance-config/instance-config.ts";
import { createInstanceModels, INSTANCE_PAYS, type InstanceModels } from "../models/models.ts";
import { PersonalSignInRecords } from "../models/personal-sign-ins.ts";
import { repoConfigLoader, spendLimitsOf } from "../repo-config/repo-config.ts";
import { createReviewEngine, type ReviewEngine } from "../review/review.ts";
import { createReviewStart, type ReviewStart } from "../review/start.ts";
import { createApprovalsEngine } from "../approvals/approvals.ts";
import { ApprovalsQueue, PullRequestApprovals } from "../approvals/approvals-state.ts";
import {
	ApprovalsEngines,
	ApprovalsEvaluations,
	ApprovalsWorkLive,
	approvalsFacts,
	approvalsHandlers,
	approvalsRequests,
	EvaluateApprovals,
	PolicyChange,
	PolicyChangeStart,
} from "../approvals/approvals-sagas.ts";
import { type ClassifierEngine, createClassifierEngine } from "../approvals/classifiers.ts";
import { ClassifierFindings, ClassifierRun } from "../approvals/classifier-run.ts";
import {
	classifierHandlers,
	ClassifierHosts,
	classifierRunContext,
	classifierRunModel,
	ClassifierRuns,
	classifierRunStore,
	ClassifierWorkLive,
	RunClassifier,
} from "../approvals/classifier-sagas.ts";
import { executionEnv } from "./coding-tools.ts";
import type { HostTool } from "../runs/agents.ts";
import type { ReviewRecords } from "../review/result.ts";
import { backendDefinition } from "../sandbox/backends.ts";
import { resolveWorkspaceEnvironment } from "../sandbox/environment.ts";
import type { SandboxBackend } from "../sandbox/sandbox.ts";
import { createStewardEngine, type StewardEngine } from "../steward/steward.ts";
import { errorText } from "../shared/errors.ts";
import { InstanceConfigSource, type LoadedInstance } from "./config-source.ts";
import type { SetupAppStore } from "../forge/setup-page.ts";
import type { SpendAccount, SpendGuard } from "../spend/spend.ts";
import { SignInStoreError } from "../models/sign-in-store.ts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { InstanceAggregate } from "./instance-aggregate.ts";
import { SpendMonth } from "./spend-month.ts";
import { type InstanceId, instanceOfKey, objectKey } from "./instance-id.ts";
import {
	conversationRows,
	deviceIdOf,
	githubAppStore,
	type InstanceSpend,
	instanceSpend,
	signInRecords,
	subscriptionSignInStore,
} from "./instance-store.ts";
import { dashboardsLive } from "./dashboards.ts";
import { PullRequest } from "./pull-request.ts";
import { GitHubForgeLive } from "./forge-live.ts";
import { RunList } from "./run-list.ts";
import { ReviewRun } from "./review-run.ts";
import { ReviewRunHosts, ReviewRunSaga, ReviewRuns, reviewRecords, reviewRunLayers, reviewSessionAccount, reviewSessionRun, reviewStarter, setReviewSubscription } from "./review-saga.ts";
import { RunAgents } from "./run-agents.ts";
import { SessionStops } from "./session-stops.ts";
import { Repo } from "./repo.ts";
import { MergeQueueStamps, RepoConfigCheck, repoRunHandlers, RepoRunStarts, repoRunStartsLive, StampMergeGroup } from "./repo-runs.ts";
import { repoRunSettingsLive } from "./repo-runs-live.ts";
import { HostStops, NeverStops } from "./saga-runs.ts";
import { type AgentAsked, type ConversationUsage, HostToolRunner, ReviewAgents, ReviewAgentsLive, RunModels, reviewProcesses } from "./review-agents.ts";
import { DeliveryInbox, Dispatch } from "./delivery-inbox.ts";
import { DispatchLive, inboxDeliveriesLive } from "./dispatch-live.ts";
import { configuredSandboxBackends, EXEC_TARGET, type OpenShipSandboxHandle, RoundSpecs, roundSandboxesLive, roundSpecsLive, SandboxBackends } from "./sandboxes.ts";
import { StewardAgentsLive, stewardProcess, StewardTools } from "./steward-agent.ts";
import { AuthorizePush, ClosePushRound, OpenPushRound, StewardPushes, stewardPushesId } from "./steward-pushes.ts";
import { StewardSession } from "./steward-session.ts";
import {
	StewardEnd,
	StewardLook,
	StewardRound,
	stewardRoundOf,
	stewardRunModel,
	stewardSessionsPort,
	stewardToolScope,
	StewardUpdate,
	StewardWork,
	stewardWorkLive,
} from "./steward-work.ts";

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
		/** The dashboard sign-in of an Instance. Default: GitHub OAuth through the GitHub App of its Instance config. */
		readonly signIn?: (instance: InstanceId, config: InstanceConfig) => ForgeSignIn;
		/** The clock of the dashboard: the time of a proxy sign-in and the time limit of a connect flow. Default: the system clock. */
		readonly clock?: Clock;
		readonly log: (message: string, error?: unknown) => void;
	}
>()("open-ship/ProgramOptions") {}

/**
 * One Instance as the program runs it: its config, Forge, models, Spend, its engines (Review, Approvals, Classifiers,
 * Steward), and what its Review Runs recorded.
 */
export interface InstanceRuntime {
	readonly config: InstanceConfig;
	readonly forge: Forge;
	readonly models: InstanceModels;
	readonly spend: InstanceSpend;
	/**
	 * The Spend guard of the Instance, which reads the Spend limits of a Repo config on `forge`. Each caller gives the
	 * Forge External System.
	 */
	readonly spendGuard: (forge: Forge) => SpendGuard;
	readonly mySignInUrl: string;
	readonly review: ReviewEngine;
	/**
	 * The engines that reach the Forge on `forge`: the Review start, the Classifiers and Approvals, with the host tools
	 * of the Classifier sessions. The sagas, the Dispatcher and the host tool runner give the Forge External System, so
	 * every call of these engines goes through its ops.
	 */
	readonly enginesWith: (forge: Forge) => ForgeEngines;
	readonly steward: StewardEngine;
	/** The Sandbox backend of the Instance, with the Sandbox lifecycle around its driver. */
	readonly sandboxes: SandboxBackend;
	/** What the Review Runs of the Instance recorded. */
	readonly reviews: ReviewRecords;
	readonly now: () => number;
	readonly log: (message: string, error?: unknown) => void;
}

/** The engines of an Instance on one Forge (`InstanceRuntime.enginesWith`). */
export interface ForgeEngines {
	readonly reviewStart: ReviewStart;
	readonly approvals: ApprovalsEngine;
	readonly classifiers: ClassifierEngine;
	/** The host tools that agents of this Instance may call, by name. */
	readonly hostTools: ReadonlyMap<string, HostTool>;
	/** The Spend guard, which reads the Spend limits of a Repo config on the same Forge. */
	readonly spend: SpendGuard;
}

/** The Instance runtimes, built once for each Instance from its Instance config. */
export class InstanceRuntimes extends Context.Service<
	InstanceRuntimes,
	{ readonly of: (instance: InstanceId) => Effect.Effect<InstanceRuntime, unknown> }
>()("open-ship/InstanceRuntimes") {}

type PullRequests = Context.Service.Shape<typeof PullRequest>;
type ApprovalsEngine = ReturnType<typeof createApprovalsEngine>;
type Instances = Context.Service.Shape<typeof InstanceAggregate>;

/** The aggregates of the Domain model, and a way to run their commands. */
interface DomainClients {
	readonly prs: PullRequests;
	readonly instances: Instances;
	/** The Spend of each month of each Instance. */
	readonly months: Context.Service.Shape<typeof SpendMonth>;
	readonly pushes: Context.Service.Shape<typeof StewardPushes>;
	readonly stewardSessions: Context.Service.Shape<typeof StewardSession>;
	/** The Classifier runs, and the Findings that each Classifier posted. */
	readonly classifierRuns: Context.Service.Shape<typeof ClassifierRun>;
	readonly classifierFindings: Context.Service.Shape<typeof ClassifierFindings>;
	readonly runList: Context.Service.Shape<typeof RunList>;
	readonly reviewRuns: Context.Service.Shape<typeof ReviewRun>;
	readonly runAgents: Context.Service.Shape<typeof RunAgents>;
	readonly sessionStops: Context.Service.Shape<typeof SessionStops>;
	/** The Approvals queue and facts of each pull request, and the Policy change Runs. */
	readonly approvals: {
		readonly queues: Context.Service.Shape<typeof ApprovalsQueue>;
		readonly facts: Context.Service.Shape<typeof PullRequestApprovals>;
		readonly repos: Context.Service.Shape<typeof Repo>;
	};
	readonly run: <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;
}

/**
 * The aggregates of the Domain model, for the services that the Domain model needs itself: the sagas need the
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
		const months = yield* SpendMonth;
		const pushes = yield* StewardPushes;
		const stewardSessions = yield* StewardSession;
		const classifierRuns = yield* ClassifierRun;
		const classifierFindings = yield* ClassifierFindings;
		const runList = yield* RunList;
		const approvals = { queues: yield* ApprovalsQueue, facts: yield* PullRequestApprovals, repos: yield* Repo };
		const reviewRuns = yield* ReviewRun;
		const runAgents = yield* RunAgents;
		const sessionStops = yield* SessionStops;
		const context = yield* Effect.context<never>();
		late.bind({
			prs,
			instances,
			months,
			pushes,
			stewardSessions,
			classifierRuns,
			classifierFindings,
			runList,
			approvals,
			reviewRuns,
			runAgents,
			sessionStops,
			run: (effect) => Effect.runPromiseWith(context)(effect as Effect.Effect<never, unknown>),
		});
	}),
);

/** How many more times a server that starts asks the Rivet engine for the GitHub App before it prints the setup URL. */
const SETUP_ANSWER_ATTEMPTS = 24;

/**
 * The Instance config source of the program: the source that the program is given, except that an Instance in setup
 * state is ready once its Instance aggregate has the GitHub App from the setup page. While an Instance waits for setup,
 * each load reads the aggregate again, so a setup that one node or server finishes ends setup state on every node, with
 * no restart. The setup page keeps the new app in the aggregate, sealed with the sign-in key.
 */
const setupEndsLive = Layer.effect(
	InstanceConfigSource,
	Effect.gen(function* () {
		const source = yield* InstanceConfigSource;
		const late = yield* LateDomain;
		const options = yield* ProgramOptions;
		const ready = new Map<InstanceId, LoadedInstance>();
		/** The Instances whose last load got no answer about the GitHub App in time: the Rivet engine did not answer. */
		const unanswered = new Set<InstanceId>();
		const reported = new Set<string>();
		/** Log a problem once, not at each load. */
		const report = (message: string) => {
			if (reported.has(message)) return;
			reported.add(message);
			options.log(message);
		};
		const storeOf = async (instance: InstanceId, secret: string) => {
			const { instances, run } = await late.clients;
			return githubAppStore({ instance, instances, run }, secret);
		};
		const appsOf = (instance: InstanceId, loaded: Extract<LoadedInstance, { kind: "setup" }>): SetupAppStore => {
			const secret = loaded.signInKey.value;
			if (secret === undefined) {
				return {
					missing: `Set ${loaded.signInKey.env} to a long random secret, and deploy the Instance again. The sign-in key seals the keys of the GitHub App in the Instance aggregate.`,
					save: async () => false,
				};
			}
			return { save: async (app) => (await storeOf(instance, secret)).save(app) };
		};
		const load = (instance: InstanceId) =>
			Effect.gen(function* () {
				const kept = ready.get(instance);
				if (kept) return kept;
				const loaded = yield* source.load(instance);
				if (loaded.kind !== "setup") return loaded;
				const waiting: LoadedInstance = {
					...loaded,
					setup: { notice: (url) => loaded.setup.notice(url), handle: (request) => loaded.setup.handle(request, appsOf(instance, loaded)) },
				};
				const secret = loaded.signInKey.value;
				if (secret === undefined) return waiting;
				// The Rivet engine may not answer yet, as a stack starts: the Instance then waits for setup a little longer.
				const app = yield* Effect.tryPromise(async () => (await storeOf(instance, secret)).read()).pipe(
					Effect.timeout("5 seconds"),
					Effect.tap(() => Effect.sync(() => unanswered.delete(instance))),
					Effect.catchCause((cause) => {
						const error = Cause.squash(cause);
						if (error instanceof SignInStoreError) {
							unanswered.delete(instance);
							report(`The GitHub App of the setup page: the key in ${loaded.signInKey.env} ${error.message}`);
						} else unanswered.add(instance);
						return Effect.succeed(undefined);
					}),
				);
				if (app === undefined) return waiting;
				const config = yield* Effect.tryPromise(() => loaded.withApp(app)).pipe(
					Effect.catchCause((cause) => {
						report(`The Instance config with the GitHub App of the setup page is not valid: ${errorText(Cause.squash(cause))}`);
						return Effect.succeed(undefined);
					}),
				);
				if (config === undefined) return waiting;
				const next: LoadedInstance = { kind: "ready", config };
				ready.set(instance, next);
				return next;
			});
		return {
			...source,
			load,
			// The setup URL is news only while the Instance waits for setup. As a stack starts, or as a deploy replaces its
			// nodes, the Rivet engine may not answer yet. The URL then waits for an answer in the background, so a server
			// that starts beside new nodes does not print it again for an Instance that has its app.
			started: (url) =>
				Effect.gen(function* () {
					const instance = yield* source.byHost("");
					if (Option.isNone(instance)) return yield* source.started(url);
					const id = instance.value;
					const waitsForSetup = load(id).pipe(
						Effect.map((loaded) => loaded.kind !== "ready"),
						Effect.catch(() => Effect.succeed(true)),
					);
					if (!(yield* waitsForSetup)) return;
					if (!unanswered.has(id)) return yield* source.started(url);
					yield* Effect.forkDetach(
						Effect.gen(function* () {
							for (let attempt = 0; attempt < SETUP_ANSWER_ATTEMPTS && unanswered.has(id); attempt++) {
								yield* Effect.sleep("5 seconds");
								if (!(yield* waitsForSetup)) return;
							}
							yield* source.started(url);
						}),
					);
				}),
		};
	}),
);

const instanceRuntimesLive = Layer.effect(
	InstanceRuntimes,
	Effect.gen(function* () {
		const source = yield* InstanceConfigSource;
		const options = yield* ProgramOptions;
		const late = yield* LateDomain;
		const sandboxBackends = yield* SandboxBackends;
		const built = new Map<InstanceId, Promise<InstanceRuntime>>();
		const build = async (instance: InstanceId, config: InstanceConfig): Promise<InstanceRuntime> => {
			const clients = await late.clients;
			const { prs, instances, months, run, pushes, stewardSessions, classifierRuns, classifierFindings, runList, approvals: approvalsClients } = clients;
			const reviews = reviewRecords(clients, run, instance);
			const models = await createInstanceModels(config, {
				...(options.extraProviders && { extraProviders: options.extraProviders }),
				personalSignIns: (secret) => new PersonalSignInRecords(signInRecords({ instance, instances, run }), secret),
				subscriptionSignIns: (secret) => subscriptionSignInStore({ instance, instances, run }, secret),
				// The start of a node builds this runtime: a read of the Instance aggregate then would wait for the node itself.
				checkSubscriptionSignIns: false,
				deviceId: deviceIdOf({ instance, instances, run }),
				// The start of a node builds this runtime: a read of the Instance aggregate then would wait for the node itself.
				personalProvidersAtStart: false,
			});
			const forge = options.forge(instance, config);
			/** The Repo configs, read on the Forge `on`. */
			const repoConfigsOn = (on: Forge) => repoConfigLoader(on, config.repoDefaults, repoConfigOptions(config.sandbox));
			const repoConfigOf = repoConfigsOn(forge);
			const spend = instanceSpend({
				instance,
				instances,
				months,
				run,
				now: options.spendNow ?? (() => new Date()),
				instanceLimit: config.spendLimit,
			});
			/** The Spend guard over the Repo configs that `configOf` reads. */
			const guardWith = (configOf: ReturnType<typeof repoConfigsOn>): SpendGuard =>
				spend.guard(async (repo, ref) => {
					const [owner = "", name = ""] = repo.split("/");
					return spendLimitsOf(await configOf({ owner, name }, ref));
				});
			const spendGuard = (on: Forge): SpendGuard => guardWith(repoConfigsOn(on));
			// The engines call each other through these callbacks.
			const review = createReviewEngine(forge, {
				checkoutDir: join(config.dataDir, "checkouts"),
				level: config.review.level,
				roles: new Set(config.modelRoles.keys()),
				starter: reviewStarter({ instance, prs, models, run, now: options.now ?? Date.now }),
				// A finished Review can change the result of `open-ship/code_review`, so the Policy is evaluated again, unless the
				// Instance config turns Approvals off.
				onDone: async (pr, headSha, runName, on) => (config.agents.approvals ? enginesWith(on).approvals.afterReview(pr, headSha, runName) : undefined),
				onReviewed: (runName, repo, level) => spend.recordReview(runName, repo, level),
				onImportantFindings: (pr, requestId) => steward.signal(pr, requestId, { type: "look" }),
			});
			const sandboxes = sandboxBackends.of(instance, config);
			for (const warning of backendDefinition(config.sandbox.backend).warnings(config.sandbox, config.dataDir)) options.log(warning);
			const steward = createStewardEngine({
				forge,
				sandboxes,
				dataDir: config.dataDir,
				triggerPhrase: config.triggerPhrase,
				roles: new Set(config.modelRoles.keys()),
				log: options.log,
				sandbox: config.sandbox,
				repoConfigOf,
				reviews,
				sessions: stewardSessionsPort({
					instance,
					models,
					roles: new Set(config.modelRoles.keys()),
					sessions: stewardSessions,
					runList,
					run,
					now: options.now ?? Date.now,
				}),
				// The push rules of ADR 0003 are rules of the StewardPushes aggregate: the Instance pushes only what it allows.
				pushRound: {
					open: async (pr, head) => {
						await run(pushes.send(new OpenPushRound({ pullRequest: stewardPushesId(instance, repoFullName(pr.repo), pr.number), head })));
					},
					close: async (pr) => {
						await run(pushes.send(new ClosePushRound({ pullRequest: stewardPushesId(instance, repoFullName(pr.repo), pr.number) })));
					},
				},
				async authorizePush(push) {
					const pullRequest = stewardPushesId(instance, repoFullName(push.pr.repo), push.pr.number);
					const { pr: _, ...request } = push;
					await run(
						pushes.send(new AuthorizePush({ pullRequest, ...request })).pipe(
							Effect.catchTags({
								OtherBranch: () => Effect.fail(new Error(`Refused: the Steward pushes only to the pull request head branch \`${push.headRef}\`.`)),
								ForcePush: () => Effect.fail(new Error("Refused: the Steward never force-pushes. Add new commits on top of the head branch.")),
								TagPush: () => Effect.fail(new Error("Refused: the Steward never pushes tags.")),
								NoRound: () => Effect.fail(new Error("Refused: the Steward pushes only while its round runs.")),
								NotOnHead: () => Effect.fail(new Error(`Refused: the push must go on top of the head commit that the round works on, not on ${push.oldSha}.`)),
							}),
						),
					);
				},
			});
			// A stored Classifier result requests an Approvals evaluation (the `ClassifierRuns` policy).
			const classifierStore = classifierRunStore({ instance, models, runs: classifierRuns, findings: classifierFindings, run });
			const requests = approvalsRequests({ instance, ...approvalsClients, run, now: options.now ?? Date.now });
			function enginesWith(on: Forge): ForgeEngines {
				const configOf = repoConfigsOn(on);
				const guard = guardWith(configOf);
				const reviewStart = createReviewStart({
					forge: on,
					repoConfigOf: configOf,
					review,
					spend: guard,
					reviewOn: config.agents.review,
					tips: config.tips,
					triggerPhrase: config.triggerPhrase,
					reviewLevel: config.review.level,
					async reviewSubscription(pr) {
						// The review slice holds the login of the commenter.
						const payer = (await run(prs.get(objectKey(instance, `${repoFullName(pr.repo)}#${pr.number}`)))).review?.subscription;
						return typeof payer === "string" ? { payer } : undefined;
					},
				});
				const classifiers = createClassifierEngine(on, {
					checkoutDir: join(config.dataDir, "checkouts"),
					roles: new Set(config.modelRoles.keys()),
					store: classifierStore,
				});
				const approvals = createApprovalsEngine(on, {
					on: config.agents.approvals,
					defaultPolicy: config.defaultPolicy,
					requests,
					facts: approvalsFacts({ instance, facts: approvalsClients.facts, run }),
					reviews,
					classifiers: classifierStore,
					now: options.now ?? Date.now,
					log: options.log,
					wakeSteward: (pr, requestId, event) => steward.signal(pr, requestId, event),
					// A custom Classifier runs on the Approvals Spend limit; at the limit it has no result.
					async startClassifier(request) {
						const limits = spendLimitsOf(await configOf(request.pr.repo, request.baseRef));
						const account = { agent: "approvals" as const, repo: repoFullName(request.pr.repo), pullRequest: request.pr.number, baseRef: request.baseRef };
						const started = await classifiers.start(request, async () => (await guard.check(account, limits)) !== undefined);
						return started !== "spend-stopped";
					},
					reviewStart,
				});
				return { reviewStart, approvals, classifiers, hostTools: new Map(classifiers.tools.map((tool) => [tool.name, tool])), spend: guard };
			}
			return {
				config,
				forge,
				models,
				spend,
				spendGuard,
				mySignInUrl: `${config.dashboard?.publicUrl ?? ""}/me/sign-in`,
				review,
				enginesWith,
				steward,
				sandboxes,
				reviews,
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

/** A model call of a session, on the models of `runtime`. */
const completeWith =
	(runtime: InstanceRuntime) =>
	(model: { readonly provider: string; readonly modelId: string }, context: unknown) => {
		const found = runtime.models.collection.getModel(model.provider, model.modelId);
		if (!found) return Promise.reject(new Error(`provider ${model.provider} has no model ${model.modelId}`));
		return runtime.models.collection.complete(found, context as never);
	};

/** The Spend that the session `rest` of an Instance recorded, by `provider/model`. */
async function recordedUsage(runtime: InstanceRuntime, rest: string): Promise<Map<string, ConversationUsage>> {
	const usage = new Map<string, ConversationUsage>();
	for (const row of await conversationRows(runtime.spend, rest)) usage.set(`${row.provider}/${row.model}`, { ...row, cost: row.cost ?? 0 });
	return usage;
}

/**
 * The models of the session of a saga Run (a Steward round, a Classifier run), with its Payer, Spend account and stops
 * from the aggregate of the Run. `roles`: the Model roles of the Run, which decide whether the Spend limits apply.
 */
function sagaRunModels(
	runtime: InstanceRuntime,
	guard: SpendGuard,
	rest: string,
	steward: Pick<NonNullable<Awaited<ReturnType<typeof stewardRunModel>>>, "name" | "paidBy" | "asked" | "refusePayment" | "stop"> & { readonly account: SpendAccount },
	roles: readonly ModelRoleName[],
) {
	const { paidBy, account } = steward;
	const limited = runtime.models.instanceMayPay(paidBy, roles);
	return {
		asked: steward.asked as AgentAsked,
		model: (role: Parameters<InstanceModels["role"]>[0]) => runtime.models.role(role, paidBy),
		complete: completeWith(runtime),
		recorded: () => recordedUsage(runtime, rest),
		async record(role: Parameters<InstanceModels["role"]>[0], provider: string, modelId: string, usage: ConversationUsage) {
			const model = runtime.models.role(role, paidBy);
			await runtime.spend.record({
				key: rest,
				runName: steward.name,
				account,
				provider,
				model: modelId,
				tokens: usage,
				cost: model.subscription ? null : usage.cost,
				payer: model.paidBy.type === "personal" ? model.paidBy.login : null,
			});
		},
		reached: async () => (limited ? guard.check(account) : undefined),
		refusePayment: steward.refusePayment,
		stop: steward.stop,
	};
}

const runModelsLive = Layer.effect(
	RunModels,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		const late = yield* LateDomain;
		const ops = yield* ForgeOps;
		// The context of the program holds the runtime context that an op of the Forge needs, as in `bindDomain`.
		const context = (yield* Effect.context<never>()) as Context.Context<RuntimeContext>;
		return {
			of: (key: string) =>
				Effect.gen(function* () {
					const instance = instanceOfKey(key);
					if (instance === undefined) return yield* Effect.fail(new Error(`The session ${key} belongs to no Instance`));
					const runtime = yield* runtimes.of(instance);
					// The Spend guard reads the Repo config through the Forge External System.
					const forge = yield* forgeOf(instance, runtime.forge).pipe(Effect.provideService(ForgeOps, ops), Effect.provideContext(context));
					const guard = runtime.spendGuard(forge);
					const rest = key.slice(instance.length + 1);
					const clients = yield* Effect.promise(() => late.clients);
					const { run, stewardSessions, classifierRuns } = clients;
					// A Steward round keeps its session in the StewardSession aggregate.
					const steward = yield* Effect.tryPromise(() => stewardRunModel(stewardSessions, run, instance, rest));
					if (steward !== undefined) return sagaRunModels(runtime, guard, rest, steward, [mappedRole(new Set(runtime.config.modelRoles.keys()), "steward")]);
					// A Classifier run keeps its session in the ClassifierRun aggregate.
					const classifier = yield* Effect.tryPromise(() => classifierRunModel(classifierRuns, run, instance, rest));
					if (classifier !== undefined) return sagaRunModels(runtime, guard, rest, classifier, classifier.roles);
					// A session of a Review Run reads its Run from the Review Run aggregate. A session of no Run spends on no account.
					const review = yield* Effect.tryPromise(() => run(reviewSessionRun(clients, instance, rest)));
					const paidBy = review?.paidBy ?? INSTANCE_PAYS;
					const reviewSpend = review === undefined ? undefined : reviewSessionAccount(runtime.review.steps, review);
					const account = reviewSpend?.account;
					const limited = reviewSpend !== undefined && runtime.models.instanceMayPay(paidBy, reviewSpend.roles as never);
					const runName = review?.name;
					return {
						asked: {} as AgentAsked,
						model: (role) => runtime.models.role(role, paidBy),
						complete: completeWith(runtime),
						recorded: () => recordedUsage(runtime, rest),
						async record(role, provider, modelId, usage) {
							if (runName === undefined || account === undefined) return;
							const model = runtime.models.role(role, paidBy);
							await runtime.spend.record({
								key: rest,
								runName,
								account,
								provider,
								model: modelId,
								tokens: usage,
								cost: model.subscription ? null : usage.cost,
								payer: model.paidBy.type === "personal" ? model.paidBy.login : null,
							});
						},
						reached: async () => (limited && account ? guard.check(account) : undefined),
						async refusePayment() {
							if (review !== undefined) await run(review.refusePayment);
						},
						async stop(stop) {
							if (review !== undefined) await run(review.stop(stop));
						},
					};
				}),
		};
	}),
);

/**
 * The Steward tools of the Instance program. The coding tools open the round's Sandbox through `AI.Sandboxes`, after
 * they put the round's spec (the Instance's backend and the Sandbox environment with its values of now) under the
 * Sandbox key. The host tools are the Steward engine's own, with their scope in the round that the StewardSession aggregate keeps.
 */
const stewardToolsLive = Layer.effect(
	StewardTools,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		const late = yield* LateDomain;
		const specs = yield* RoundSpecs;
		const sandboxes = yield* Sandboxes;
		const ops = yield* ForgeOps;
		// The context of the program holds the runtime context that an op of the Forge needs, as in `bindDomain`.
		const context = (yield* Effect.context<never>()) as Context.Context<RuntimeContext>;
		const envs = new Map<string, ReturnType<typeof executionEnv>>();
		return {
			round: (sessionKey) =>
				Effect.promise(async () => {
					const instance = instanceOfKey(sessionKey);
					if (instance === undefined) return undefined;
					const { run, stewardSessions } = await late.clients;
					return stewardRoundOf(stewardSessions, run, sessionKey).catch(() => undefined);
				}),
			env: (round) =>
				Effect.gen(function* () {
					const cached = envs.get(round.sandboxId);
					if (cached) return cached.env;
					const runtime = yield* runtimes.of(round.instance);
					// The values of now. An environment that the Instance config no longer has gives no Sandbox.
					const environment = yield* Effect.try(() => resolveWorkspaceEnvironment(runtime.config.sandbox, round.environment));
					specs.put(round.sandboxId, { backend: runtime.sandboxes, environment });
					const handle = (yield* sandboxes.open(round.sandboxId)) as OpenShipSandboxHandle;
					const made = executionEnv(handle[EXEC_TARGET]);
					envs.set(round.sandboxId, made);
					return made.env;
				}),
			host: (round, name, args) =>
				Effect.gen(function* () {
					const runtime = yield* runtimes.of(round.instance).pipe(Effect.mapError((error) => new Error(errorText(error))));
					// The tools push, reply and rerun through the Forge External System.
					const forge = yield* forgeOf(round.instance, runtime.forge).pipe(Effect.provideService(ForgeOps, ops), Effect.provideContext(context));
					const tool = runtime.steward.withForge(forge).tools.find((t) => t.name === name);
					if (tool === undefined) return yield* Effect.fail(new Error(`No Steward tool ${name}`));
					return yield* Effect.tryPromise({
						try: async () => {
							const { run, stewardSessions } = await late.clients;
							const { scope, update } = await stewardToolScope(stewardSessions, run, round);
							return tool.execute(args as never, { scope, environment: round.environment, update });
						},
						catch: (error) => (error instanceof Error ? error : new Error(String(error))),
					});
				}),
			release(sandboxId) {
				envs.get(sandboxId)?.close();
				envs.delete(sandboxId);
			},
		};
	}),
);

/** Runs the host tools of each Instance for its agent sessions. The tools reach the Forge through the Forge External System. */
const hostToolRunnerLive = Layer.effect(
	HostToolRunner,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		const ops = yield* ForgeOps;
		// The context of the program holds the runtime context that an op of the Forge needs, as in `bindDomain`.
		const context = (yield* Effect.context<never>()) as Context.Context<RuntimeContext>;
		return {
			run: (instance, name, args, scope) =>
				Effect.gen(function* () {
					const runtime = yield* runtimes.of(instance as InstanceId).pipe(Effect.orDie);
					const forge = yield* forgeOf(instance, runtime.forge).pipe(Effect.provideService(ForgeOps, ops), Effect.provideContext(context));
					const tool = runtime.enginesWith(forge).hostTools.get(name);
					if (tool === undefined) return yield* Effect.fail(new Error(`The Instance has no tool ${name}`));
					return yield* Effect.tryPromise({
						try: () =>
							tool.execute(args as never, {
								scope: scope as Json,
								environment: null,
								update: () => Promise.reject(new Error("A host tool of the Instance program cannot change its scope yet")),
							}),
						catch: (error) => (error instanceof Error ? error : new Error(String(error))),
					});
				}),
		};
	}),
);

/** The Forge of an Instance through the Forge External System, for the engines that the sagas run. */
const externalForge = (runtimes: Context.Service.Shape<typeof InstanceRuntimes>, ops: Context.Service.Shape<typeof ForgeOps>, context: Context.Context<RuntimeContext>) =>
	(instance: InstanceId) =>
		Effect.gen(function* () {
			const runtime = yield* runtimes.of(instance);
			const forge = yield* forgeOf(instance, runtime.forge).pipe(Effect.provideService(ForgeOps, ops), Effect.provideContext(context));
			return runtime.enginesWith(forge);
		});

/** The Approvals engine of each Instance runtime on the Forge External System, for the Approvals sagas. */
const approvalsWorkLive = ApprovalsWorkLive.pipe(
	Layer.provide(
		Layer.effect(
			ApprovalsEngines,
			Effect.gen(function* () {
				const enginesOf = externalForge(yield* InstanceRuntimes, yield* ForgeOps, (yield* Effect.context<never>()) as Context.Context<RuntimeContext>);
				return { of: (instance) => Effect.map(enginesOf(instance), (engines) => engines.approvals) };
			}),
		),
	),
	Layer.provide(GitHubForgeLive),
);

/**
 * The Classifier engine of each Instance runtime on the Forge External System, for the `RunClassifier` saga. Its
 * agents are sessions of the Review agents.
 */
const classifierWorkLive = ClassifierWorkLive.pipe(
	Layer.provide(
		Layer.effect(
			ClassifierHosts,
			Effect.gen(function* () {
				const runtimes = yield* InstanceRuntimes;
				const late = yield* LateDomain;
				const agents = yield* ReviewAgents;
				const enginesOf = externalForge(runtimes, yield* ForgeOps, (yield* Effect.context<never>()) as Context.Context<RuntimeContext>);
				return {
					of: (instance) =>
						Effect.zipWith(runtimes.of(instance), enginesOf(instance), (runtime, engines) => ({
							engine: engines.classifiers,
							models: runtime.models,
							spend: engines.spend,
							mySignInUrl: runtime.mySignInUrl,
							log: runtime.log,
							context: async (runName: string, run: <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>) => {
								const { classifierRuns } = await late.clients;
								return classifierRunContext({ instance, runName, runs: classifierRuns, run, agents, models: runtime.models, now: runtime.now });
							},
						})),
				};
			}),
		),
	),
	Layer.provide(GitHubForgeLive),
);

/** On Rivet, the wait of an agent activity that runs again after a restart (see `ReviewRunHost.resumedAgentGraceMs`). */
const RESUMED_AGENT_GRACE_MS = 30_000;

/** The Instance runtimes as the ReviewRun saga reads them. */
const reviewRunHostsLive = (resumedAgentGraceMs: number) =>
	Layer.effect(
		ReviewRunHosts,
		Effect.gen(function* () {
			const runtimes = yield* InstanceRuntimes;
			return {
				of: (instance) =>
					Effect.map(runtimes.of(instance), (r) => ({
						steps: r.review.steps,
						forge: r.forge,
						models: r.models,
						spend: r.spendGuard,
						mySignInUrl: r.mySignInUrl,
						now: r.now,
						log: r.log,
						resumedAgentGraceMs,
					})),
			};
		}),
	);

/**
 * The Domain model of the Instance program: the aggregates of each Run kind with their policies and sagas, the inboxes
 * of the webhook deliveries with the policy that dispatches them, and the list of the Runs of each Instance.
 */
export class OpenShip extends Domain.Model("OpenShip", {
	aggregates: [
		PullRequest,
		InstanceAggregate,
		SpendMonth,
		DeliveryInbox,
		StewardPushes,
		Repo,
		StewardSession,
		ApprovalsQueue,
		PullRequestApprovals,
		ClassifierRun,
		ClassifierFindings,
		ReviewRun,
		RunAgents,
		SessionStops,
	],
	views: [RunList],
	policies: [Dispatch, RepoConfigCheck, MergeQueueStamps, StewardWork, ApprovalsEvaluations, PolicyChangeStart, ClassifierRuns, ReviewRuns],
	sagas: [StampMergeGroup, StewardLook, StewardRound, StewardUpdate, StewardEnd, EvaluateApprovals, PolicyChange, RunClassifier, ReviewRunSaga],
}) {}

/**
 * The Dispatcher of an Instance, as the `Dispatch` policy runs it. `forge` is the Forge External System, so the reads
 * of the Dispatcher, its reactions and its refusal comments go through it. The targets start the Runs of a Repo with a
 * command on the Repo (`repoRuns`), and the other Runs through the engines of the Instance.
 */
export function instanceDispatcher(
	instance: InstanceId,
	runtime: InstanceRuntime,
	forge: Forge,
	repoRuns: Context.Service.Shape<typeof RepoRunStarts>,
	/** Sets the Review subscription of a pull request on its review slice (`setReviewSubscription` of `review-saga.ts`). */
	setSubscription: (pr: PullRequestRef, payer: string | null) => Promise<void>,
): Dispatcher {
	const { config, steward, log } = runtime;
	const { reviewStart, approvals } = runtime.enginesWith(forge);
	const repoConfigOf = repoConfigLoader(forge, config.repoDefaults, repoConfigOptions(config.sandbox));
	return createDispatcher({
		repos: config.repos,
		repoConfigOf,
		agents: config.agents,
		triggerPhrase: config.triggerPhrase,
		forge,
		reviewStart,
		spend: runtime.spendGuard(forge),
		log: (message) => log(message),
		targets: {
			checkRepoConfig: (request) => repoRuns.checkRepoConfig(instance, request),
			evaluateApprovals: (request) => approvals.start(request),
			stampMergeGroup: (request) => repoRuns.stampMergeGroup(instance, request),
			policyChanged: (request) => approvals.policyChanged(request),
			setReviewSubscription: setSubscription,
			startSteward: (request, spendStopped) => steward.request(request, spendStopped),
			signalSteward: (pr, deliveryId, event) => steward.signal(pr, deliveryId, event),
			stewardBaseMoved: (repo, branch, deliveryId) => steward.baseMoved(repo, branch, deliveryId),
		},
	});
}

/**
 * Builds the runtime of each Instance that the config source names for the start, so that a Model role with an unknown
 * provider or model stops the start with an `InstanceConfigError`.
 */
const startInstances = Layer.effectDiscard(
	Effect.gen(function* () {
		const source = yield* InstanceConfigSource;
		const runtimes = yield* InstanceRuntimes;
		for (const instance of source.startup ?? []) yield* runtimes.of(instance);
	}),
);

/**
 * The Instance program, with Pi storage from `storage`. It needs the hosts: a Domain platform, an object host for the
 * agent sessions, and the runtime context, as the in-memory hosts of the tests or Rivet give them. `sandboxes`: the
 * Sandbox backend of each Instance; the default is the backend that its Instance config names. `stops`: what a stop of
 * the host does to a saga activity in flight; the default is nothing, as on a node that a stop kills. The in-memory
 * test harness gives its own (see `saga-runs.ts`).
 */
export function reviewProgram(
	storage: Layer.Layer<Pi.Storage>,
	options: { readonly sandboxes?: Layer.Layer<SandboxBackends>; readonly stops?: Layer.Layer<HostStops> } = {},
) {
	const processes = AI.layerObjects(Layer.mergeAll(reviewProcesses(storage), stewardProcess(storage)));
	// Only the Steward tools see the `AI.Sandboxes` Layer: a harness that sees one opens a Sandbox of its own for each call.
	const tools = stewardToolsLive.pipe(Layer.provide(Layer.merge(roundSandboxesLive.pipe(Layer.provideMerge(roundSpecsLive)), GitHubForgeLive)));
	const agents = Layer.mergeAll(ReviewAgentsLive, StewardAgentsLive).pipe(Layer.provide(processes), Layer.provideMerge(tools));
	const domain = OpenShip.layer(
		Layer.mergeAll(DispatchLive.pipe(Layer.provide(repoRunStartsLive)), repoRunHandlers, stewardWorkLive, approvalsHandlers, classifierHandlers, reviewRunLayers),
	);
	const program = Layer.mergeAll(inboxDeliveriesLive, bindDomain, dashboardsLive).pipe(
		Layer.provideMerge(domain),
		// The Forge External System and the stops of the host are for the sagas.
		// A host with stops of its own (the tests) resumes a session when it opens: its agent activities need no grace.
		Layer.provide(
			Layer.mergeAll(
				agents,
				reviewRunHostsLive(options.stops ? 0 : RESUMED_AGENT_GRACE_MS),
				GitHubForgeLive,
				repoRunSettingsLive,
				approvalsWorkLive,
				classifierWorkLive.pipe(Layer.provide(agents)),
				options.stops ?? NeverStops,
			),
		),
		Layer.provide(Layer.mergeAll(runModelsLive, hostToolRunnerLive).pipe(Layer.provide(GitHubForgeLive))),
		Layer.provideMerge(instanceRuntimesLive),
		Layer.provideMerge(setupEndsLive),
		Layer.provideMerge(lateDomainLive),
		Layer.provide(options.sandboxes ?? configuredSandboxBackends()),
	);
	return startInstances.pipe(Layer.provideMerge(program));
}

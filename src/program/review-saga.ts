// The Review Run as a Domain saga. A Review starts with `RequestReview` on the pull request aggregate; the ReviewRuns
// policy opens the Review Run aggregate and starts the ReviewRun saga. The saga runs each step of the Review engine
// (`src/review/review.ts`) in an activity: start, checkout (Reuse), instructions, follow-ups, find, verify and post.
// The follow-ups, the Lenses and the verifiers each run as an agent activity of their own, in parallel. Before each
// step that calls a model, an activity checks the Spend. A Spend limit, a refused payment, a rejected Personal
// sign-in or a Run that nothing pays for runs the stop branch; an error that does not pass runs the fail branch. The
// last activity ends the Run on its aggregate and on the pull request.
//
// The facts of the Review live in typed state: the Review Run aggregate (`review-run.ts`) and the review slice of the
// pull request aggregate (`review-slice.ts`). The legacy reader answers the old record keys of the Review from them,
// so the Approvals, the Steward and the dashboard read them as before.
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Domain from "@alchemy.run/domain";
import { Activity } from "effect/workflow";
import { forgeOf } from "../forge/forge.external.ts";
import type { Forge as ForgeApi, PullRequestRef } from "../forge/forge.ts";
import type { InstanceModels, PaidBy } from "../models/models.ts";
import type { AgentResult, Finding, LastReview, ReviewAgentAsk, ReviewFacts, ReviewInput, ReviewRunOf, ReviewStarter, ReviewState, ReviewSteps } from "../review/review.ts";
import { initialReviewState } from "../review/review.ts";
import type { LensName } from "../review/lenses.ts";
import { ModelPaymentRefused, notPaidStop, PersonalSignInRejected, type RunStop, spendStop } from "../runs/stops.ts";
import type { Json, StartRunResult } from "../runs/workflow.ts";
import type { SpendAccount, SpendGuard } from "../spend/spend.ts";
import { errorText, ForgeAccessError, isTransientError } from "../shared/errors.ts";
import { forgeErrorOfStop } from "./agent-stop.ts";
import { type InstanceId, instanceOfKey, objectKey } from "./instance-id.ts";
import { legacyReader } from "./legacy-records.ts";
import { PullRequest, handledBefore, pullRequestOf } from "./pull-request.ts";
import { ReviewAgents, type LiveAgent } from "./review-agents.ts";
import {
	REVIEW_KIND,
	CompleteReviewCheck,
	EndReviewRun,
	OpenReviewRun,
	RecordReviewCheck,
	RecordReviewPosted,
	ReviewRun,
	type ReviewRunFacts,
	ReviewRunOutcome,
	type ReviewRunState,
	reviewRunId,
} from "./review-run.ts";
import {
	FinishReview,
	RecordDisprovedThread,
	RecordResolvedThreads,
	RecordReviewAnswer,
	RequestReview,
	ReviewRequested,
	ReviewRunInput,
	reviewStartBlocked,
	SetNewestReview,
	SetReviewLevel,
	SetReviewSubscription,
} from "./review-slice.ts";
import type { RunRow } from "./run-list.ts";
import { RunAgents, StartRunAgent } from "./run-agents.ts";
import { untilStopped } from "./saga-runs.ts";
import { RefuseSessionPayment, SessionStops, StopSession } from "./session-stops.ts";
import type { AgentStop } from "./agent-stop.ts";

/** How many times a step runs before its transient error fails the Run, and the wait before each retry. */
const STEP_ATTEMPTS = 3;
const STEP_RETRY_DELAYS_MS = [1_000, 5_000];

/** A Review Run name: `owner/repo#n/review/<sha>`, or `.../<count>` for a Run that a person asked for again. */
const REVIEW_RUN = /^[^/#\s]+\/[^/#\s]+#\d+\/review\/[^/]+(?:\/\d+)?$/;

/** Whether `name` names a Review Run. */
export function isReviewRun(name: string): boolean {
	return REVIEW_RUN.test(name);
}

/** What the ReviewRun saga needs of one Instance. */
export interface ReviewRunHost {
	readonly steps: ReviewSteps;
	/** The Forge of the Instance, for the git ops that stay on the node (the checkout). */
	readonly forge: ForgeApi;
	readonly models: InstanceModels;
	readonly spend: SpendGuard;
	/** The "My AI subscription" page of the dashboard, which the comment of a Run that nothing pays for links to. */
	readonly mySignInUrl: string;
	readonly now: () => number;
	readonly log: (message: string, error?: unknown) => void;
	/**
	 * How long an agent activity that runs again waits before it calls the session of its agent. After a SIGKILL of a
	 * Rivet node, the session resumes the turn that the kill cut off with its own alarm, about 30 s later. A call that
	 * comes before that alarm stops the resume: the session stays at work, and a prompt waits until its action times
	 * out. 0 on a host whose sessions resume when they open (the in-memory host of the tests).
	 */
	readonly resumedAgentGraceMs: number;
}

export class ReviewRunHosts extends Context.Service<ReviewRunHosts, { readonly of: (instance: InstanceId) => Effect.Effect<ReviewRunHost, unknown> }>()(
	"open-ship/ReviewRunHosts",
) {}

const SpendStopSchema = Schema.Struct({ message: Schema.String, skip: Schema.optional(Schema.Boolean), monthly: Schema.optional(Schema.Boolean) });
const RunStopSchema = Schema.Struct({
	reason: Schema.Literals(["spend", "not-paid", "sign-in-rejected", "payment"]),
	title: Schema.String,
	message: Schema.String,
	pausable: Schema.optional(Schema.Boolean),
});

/** A stop ended the Run before its next step: the saga runs its stop branch. */
export class ReviewStopped extends Schema.TaggedError<ReviewStopped>()("ReviewStopped", { stop: RunStopSchema }) {}

/** A step failed after its attempts. `access`: the Forge refused access; the Run ends with no fail branch. */
export class ReviewStepFailed extends Schema.TaggedError<ReviewStepFailed>()("ReviewStepFailed", { message: Schema.String, access: Schema.Boolean }) {}

export class ReviewRunSaga extends Domain.Saga("ReviewRunSaga", {
	key: Schema.String,
	input: {
		instance: Schema.String,
		run: Schema.String,
		pullRequest: Schema.String,
		input: ReviewRunInput,
		/** What pays (`PaidBy`), as JSON text. */
		paidBy: Schema.String,
	},
	result: { outcome: ReviewRunOutcome },
}) {}

/** When a Review is requested, open its Review Run aggregate and start its saga. */
export class ReviewRuns extends Domain.Policy("ReviewRuns", { from: PullRequest, on: [ReviewRequested] }) {}

export const ReviewRunsLive = ReviewRuns.toLayer(
	Effect.gen(function* () {
		const runs = yield* ReviewRun;
		const sagas = yield* ReviewRunSaga;
		return ({ source, event }) =>
			Effect.gen(function* () {
				const instance = instanceOfKey(source.id);
				if (instance === undefined) return;
				const id = reviewRunId(instance, event.run);
				const { input } = event;
				const facts: ReviewRunFacts = {
					name: event.run,
					pullRequest: source.id,
					repo: `${input.owner}/${input.repo}`,
					number: input.number,
					headSha: input.headSha,
					baseRef: input.baseRef ?? null,
					level: input.level,
					check: input.check ?? event.run,
					paidBy: event.paidBy,
					startedAt: event.at,
				};
				yield* runs.send(new OpenReviewRun({ reviewRun: id, run: facts }), { commandId: `${id}/open` });
				yield* sagas.start(id, { instance, run: event.run, pullRequest: source.id, input, paidBy: event.paidBy });
			}).pipe(Effect.orDie);
	}),
);

type PullRequests = Context.Service.Shape<typeof PullRequest>;
type ReviewRuns_ = Context.Service.Shape<typeof ReviewRun>;
type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;

/** The facts of the Review Run `id` on the aggregates, as the steps of the engine read and record them. */
function factsOf(options: {
	readonly prs: PullRequests;
	readonly runs: ReviewRuns_;
	readonly run: RunPromise;
	readonly instance: InstanceId;
	readonly runName: string;
	readonly pullRequest: string;
	readonly headSha: string;
	readonly now: () => number;
}): ReviewFacts {
	const { prs, runs, run, instance, runName, pullRequest } = options;
	const id = reviewRunId(instance, runName);
	const review = async () => (await run(prs.get(pullRequest))).review;
	const own = () => run(runs.get(id));
	return {
		lastReview: async () => ((await review())?.last as LastReview | null | undefined) ?? null,
		findingsOf: async (other) => findingsOfState(await run(runs.get(reviewRunId(instance, other)))),
		disprovedComments: async (threadId) => (await review())?.disproved[threadId],
		recordDisproved: (threadId, comments) =>
			run(prs.send(new RecordDisprovedThread({ pullRequest, threadId, comments }), { commandId: `${id}/disproved/${threadId}` })).then(() => {}),
		setLevel: (externalId, level) => run(prs.send(new SetReviewLevel({ pullRequest, externalId, level }), { commandId: `${id}/level` })).then(() => {}),
		recordResolved: (threads) =>
			run(prs.send(new RecordResolvedThreads({ pullRequest, run: runName, threads }), { commandId: `${id}/resolved` })).then(() => {}),
		posted: async () => (await own()).status !== "Running",
		async recordPosted(open) {
			// The command id makes a repeat a receipt; a Run that posted before is refused, and records nothing new.
			await run(
				runs
					.send(new RecordReviewPosted({ reviewRun: id, findings: JSON.stringify(open) }), { commandId: `${id}/posted` })
					.pipe(Effect.catchTag("ReviewAlreadyPosted", () => Effect.void)),
			);
			await run(prs.send(new SetNewestReview({ pullRequest, headSha: options.headSha, run: runName }), { commandId: `${id}/newest` }));
		},
		recordAnswer: (externalId, last) =>
			run(prs.send(new RecordReviewAnswer({ pullRequest, externalId, at: options.now(), last }), { commandId: `${id}/answer` })).then(() => {}),
		finish: () => run(prs.send(new FinishReview({ pullRequest, run: runName }), { commandId: `${id}/finish` })).then(() => {}),
		checkCompleted: async () => (await own()).checkCompleted,
		recordCheckCompleted: () =>
			run(
				runs
					.send(new CompleteReviewCheck({ reviewRun: id }), { commandId: `${id}/check-completed` })
					.pipe(Effect.catchTag("CheckAlreadyCompleted", () => Effect.void)),
			).then(() => {}),
	};
}

/** The Findings that a Review Run recorded when it posted its review; `null` when it recorded none. */
function findingsOfState(state: ReviewRunState): Finding[] | null {
	return state.findings === null ? null : (JSON.parse(state.findings) as Finding[]);
}

/** What an agent activity gives: the input of the output tool, or why there is none (a model error). */
const AgentAnswer = Schema.Struct({ value: Schema.optional(Schema.Unknown), error: Schema.optional(Schema.String) });

export const ReviewRunSagaLive = ReviewRunSaga.toLayer(
	Effect.gen(function* () {
		const prs = yield* PullRequest;
		const runs = yield* ReviewRun;
		const agentsOfRuns = yield* RunAgents;
		const sessionStops = yield* SessionStops;
		const agents = yield* ReviewAgents;
		const hosts = yield* ReviewRunHosts;
		return Effect.fn(function* (payload) {
			const instance = payload.instance as InstanceId;
			const runName = payload.run;
			const id = payload.key;
			const input = payload.input as ReviewInput;
			const paidBy = JSON.parse(payload.paidBy) as PaidBy;
			const pr: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
			let state: ReviewState = initialReviewState();

			/** The host of the Instance, its Forge through the External System, and the Run as the steps get it. */
			const context = Effect.gen(function* () {
				const host = yield* Effect.orDie(hosts.of(instance));
				const forge = yield* forgeOf(instance, host.forge);
				const services = yield* Effect.context<RuntimeContext>();
				const run: RunPromise = (effect) => Effect.runPromiseWith(services)(effect);
				const facts = factsOf({ prs, runs, run, instance, runName, pullRequest: payload.pullRequest, headSha: input.headSha, now: host.now });
				const of: ReviewRunOf = { runName, paidBy, forge, facts };
				return { host, forge, run, of };
			});

			/**
			 * Run `body` with the attempts of a step: a transient error runs it again, up to `STEP_ATTEMPTS` times in all.
			 * Then the step fails with `ReviewStepFailed`.
			 */
			const attempts = <A>(name: string, host: ReviewRunHost, body: () => Promise<A>) =>
				Effect.gen(function* () {
					for (let attempt = 1; ; attempt++) {
						const exit = yield* Effect.exit(Effect.tryPromise({ try: body, catch: (error) => error }));
						if (Exit.isSuccess(exit)) return exit.value;
						const error = Cause.squash(exit.cause);
						if (error instanceof ForgeAccessError) {
							host.log(`${error.message}. The Run stopped; the next event starts it again.`);
							return yield* new ReviewStepFailed({ message: error.message, access: true });
						}
						if (attempt < STEP_ATTEMPTS && isTransientError(error)) {
							host.log(`Run ${runName}: the step ${name} failed, and runs again`, error);
							yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, STEP_RETRY_DELAYS_MS[attempt - 1])));
							continue;
						}
						host.log(`Run ${runName}: the step ${name} failed`, error);
						return yield* new ReviewStepFailed({ message: errorText(error), access: false });
					}
				});

			/** One step of the engine in an activity of its own; its result is journaled through `success`. */
			const step = <S extends Schema.Top>(name: string, success: S, body: (c: Effect.Success<typeof context>) => Promise<S["Type"]>) =>
				Activity.make({
					name,
					success,
					error: ReviewStepFailed,
					// A stop of the host cuts off any activity, also a short one: the next boot runs it again, on its own services.
					execute: untilStopped(Effect.flatMap(context, (c) => attempts(name, c.host, () => body(c)))),
				});

			/** The Spend check before a step that calls a model: it applies when the Instance Credential may pay. */
			const spendCheck = (phase: string) =>
				Effect.flatMap(
					step(`spend/${phase}`, Schema.NullOr(SpendStopSchema), async ({ host }) =>
						host.models.instanceMayPay(paidBy, host.steps.roles(input)) ? ((await host.spend.check(host.steps.account(input))) ?? null) : null,
					),
					(limit) => (limit === null ? Effect.void : Effect.fail(new ReviewStopped({ stop: spendStop(limit) }))),
				);

			/** One agent session in an activity of its own. A stop of the host cuts it off, and the next boot runs it again. */
			const agent = <T>(ask: ReviewAgentAsk) =>
				Effect.map(Activity.make({
					name: ask.key,
					success: AgentAnswer,
					error: Schema.Union([ReviewStopped, ReviewStepFailed]),
					execute: untilStopped(
						Effect.gen(function* () {
							const { host, forge, run } = yield* context;
							// An agent that this Run started before: the activity runs again after a stop of the host.
							const seen = yield* Effect.orDie(agentsOfRuns.get(id));
							if (host.resumedAgentGraceMs > 0 && seen.agents.some((agent) => agent.key === ask.key)) {
								yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, host.resumedAgentGraceMs)));
							}
							const prompt = yield* attempts(ask.key, host, () => ask.prompt(forge));
							yield* attempts(ask.key, host, () =>
								run(
									agentsOfRuns.send(
										new StartRunAgent({ run: id, agent: { key: ask.key, role: ask.role, output: ask.output, checkout: ask.checkout ?? null } }),
										{ commandId: `${id}/agent/${ask.key}` },
									),
								),
							);
							const answer = yield* agents
								.run(instance, runName, ask.key, { role: ask.role, prompt, output: { name: ask.output }, ...(ask.checkout !== undefined && { checkout: ask.checkout }) })
								.pipe(Effect.mapError((error) => new ReviewStepFailed({ message: errorText(error), access: false })));
							if (answer.value !== undefined) return { value: answer.value };
							const told = yield* Effect.orDie(sessionStops.get(objectKey(instance, `${runName}/${ask.key}`)));
							const stop: AgentStop | null = told.stop;
							// The Spend check of the session could not read the Forge: the Run stops, and the next event starts it again.
							if (stop?.reason === "forge") {
								const error = forgeErrorOfStop(stop);
								host.log(`${error.message}. The Run stopped; the next event starts it again.`);
								return yield* new ReviewStepFailed({ message: error.message, access: true });
							}
							if (stop?.reason === "spend") return yield* new ReviewStopped({ stop: spendStop(stop.stop) });
							// A model call that a rejected refresh failed sets the Member's state to needs-reconnect: the Run ends.
							if (paidBy.type === "personal") {
								const signIn = yield* Effect.promise(() => host.models.personalSignIns?.read(paidBy.login).catch(() => undefined) ?? Promise.resolve(undefined));
								if (signIn?.state === "needs-reconnect") return yield* new ReviewStopped({ stop: new PersonalSignInRejected(paidBy).runStop(host.mySignInUrl) });
							}
							if (told.refused) return yield* new ReviewStopped({ stop: new ModelPaymentRefused().runStop() });
							return stop?.reason === "model-error" ? { error: stop.error } : {};
						}),
					),
				}), (answer) => answer as AgentResult<T>);

			/** Run agents in parallel; a stop or a failure of one ends the step once every agent ended. */
			const inParallel = <T>(asks: readonly (ReviewAgentAsk | undefined)[]) =>
				Effect.gen(function* () {
					const results = yield* Effect.all(
						asks.map((ask) => (ask === undefined ? Effect.succeed(undefined) : agent<T>(ask))),
						{ concurrency: "unbounded", mode: "result" },
					);
					const failed = results.find(Result.isFailure);
					if (failed !== undefined) return yield* Effect.fail(failed.failure);
					return results.map((result) => (Result.isSuccess(result) ? result.success : undefined));
				});

			const review = Effect.gen(function* () {
				const checkId = yield* step("start", Schema.Number, async ({ host, of, run }) => {
					const checkId = await host.steps.start(input, of);
					await run(runs.send(new RecordReviewCheck({ reviewRun: id, checkId }), { commandId: `${id}/check` }));
					return checkId;
				});
				state = { ...state, checkId };
				// A Run that nothing pays for does only its first step (the Review creates its Check there), then ends.
				if (paidBy.type === "none") {
					const stop = yield* step("not-paid", RunStopSchema, async ({ host }) => notPaidStop(paidBy, host.mySignInUrl));
					return yield* new ReviewStopped({ stop });
				}
				const checkout = yield* step("checkout", Schema.Unknown, ({ host, of }) => host.steps.checkout(input, of));
				state = { ...state, ...(checkout as Partial<ReviewState>) };
				if (state.reused === null) {
					const instructions = yield* step("instructions", Schema.Unknown, async ({ host, of }) => (await host.steps.instructions(input, of)) ?? "none");
					if (instructions !== "none") {
						state = { ...state, instructions: instructions as ReviewState["instructions"] };
						yield* spendCheck("followUp");
						const plan = (yield* step("follow-up/plan", Schema.Unknown, ({ host, of }) => host.steps.followUpPlan(input, of))) as Awaited<
							ReturnType<ReviewSteps["followUpPlan"]>
						>;
						let earlier: ReviewState["earlier"] = [];
						if (plan.found.length > 0) {
							const host = yield* hostsOf();
							// A thread that a follow-up disproved before, with no comment since, gets no follow-up.
							const results = yield* inParallel(plan.found.map((finding, index) => (plan.known[index] ? undefined : host.steps.followUpAsk(input, state, finding))));
							earlier = (yield* step("follow-up/apply", Schema.Unknown, ({ host, of }) =>
								host.steps.followUpApply(input, plan, results as never, of),
							)) as ReviewState["earlier"];
						}
						state = { ...state, earlier };
					}
					yield* spendCheck("find");
					const found = yield* step("find/start", Schema.Unknown, ({ host, of }) => host.steps.findStart(input, state, of));
					state = { ...state, ...(found as Partial<ReviewState>) };
					const host = yield* hostsOf();
					const reports = yield* inParallel<{ findings: never[] }>(host.steps.lenses(input).map((lens: LensName) => host.steps.lensAsk(input, state, lens)));
					const merged = (yield* step("find/merge", Schema.Unknown, ({ host, of }) => host.steps.findMerge(input, state, reports as never, of))) as {
						verify: boolean;
						state: Partial<ReviewState>;
					};
					state = { ...state, ...merged.state };
					if (merged.verify) {
						yield* spendCheck("verify");
						const verdicts = yield* inParallel(host.steps.verifyAsks(input, state));
						const verified = yield* step("verify/merge", Schema.Unknown, ({ host, of }) => host.steps.verifyMerge(input, state, verdicts as never, of));
						state = { ...state, ...(verified as Partial<ReviewState>) };
					}
				}
				yield* step("post", Schema.Null, async ({ host, of }) => {
					await host.steps.post(input, state, of);
					return null;
				});
				return "done" as const;
			});

			/** The host of the Instance, outside an activity: for what the saga only reads of the engine (the agents to ask). */
			function hostsOf() {
				return Effect.orDie(hosts.of(instance));
			}

			const outcome = yield* review.pipe(
				Effect.catchTag("ReviewStopped", ({ stop }) =>
					step("stop", Schema.Null, async ({ host, of }) => {
						await host.steps.stop(input, state, of, stop as RunStop);
						return null;
					}).pipe(
						Effect.as("stopped" as const),
						Effect.catchTag("ReviewStepFailed", () => Effect.succeed("failed" as const)),
					),
				),
				Effect.catchTag("ReviewStepFailed", (failed) =>
					failed.access
						? Effect.succeed("failed" as const)
						: step("fail", Schema.Null, async ({ host, of }) => {
								await host.steps.fail(input, state, of, failed.message);
								return null;
							}).pipe(
								Effect.as("failed" as const),
								Effect.catchTag("ReviewStepFailed", () => Effect.succeed("failed" as const)),
							),
				),
			);
			yield* Activity.make({
				name: "end",
				execute: untilStopped(
					Effect.gen(function* () {
						const host = yield* Effect.orDie(hosts.of(instance));
						yield* runs.send(new EndReviewRun({ reviewRun: id, outcome, at: host.now() }), { commandId: `${id}/end` });
						yield* prs.send(new FinishReview({ pullRequest: payload.pullRequest, run: runName }), { commandId: `${id}/finish` });
					}).pipe(Effect.orDie),
				),
			});
			return { outcome };
		});
	}),
);

/**
 * The starter of the Review engine on the Instance program: it decides the Payer, checks the Spend when the Instance
 * Credential may pay, and sends `RequestReview` to the pull request aggregate.
 */
export function reviewStarter(options: {
	readonly instance: InstanceId;
	readonly prs: PullRequests;
	readonly models: InstanceModels;
	readonly run: RunPromise;
	readonly now: () => number;
}): ReviewStarter {
	const { instance, prs, models, run } = options;
	const idOf = (name: string) => {
		const id = pullRequestOf(instance, name);
		if (id === undefined) throw new Error(`The Run name ${JSON.stringify(name)} names no pull request`);
		return id;
	};
	return {
		async lastReview(pr) {
			const state = await run(prs.get(idOf(`${pr.repo.owner}/${pr.repo.name}#${pr.number}`)));
			return (state.review?.last as LastReview | null | undefined) ?? null;
		},
		async start(request): Promise<StartRunResult> {
			const paidBy = await models.paidBy(request.payer, request.roles);
			const pullRequest = idOf(request.name);
			const at = options.now();
			if (request.spendStopped && models.instanceMayPay(paidBy, request.roles)) {
				// A request that starts nothing never checks the Spend, so it never says that a Spend limit stopped it.
				const state = await run(prs.get(pullRequest));
				const blocked = reviewStartBlocked(state.review, handledBefore(state.requests, state.requestTimes, request.requestId, at), request);
				if (blocked !== undefined) return blocked;
				if (await request.spendStopped()) return "spend-stopped";
			}
			const command = new RequestReview({
				pullRequest,
				name: request.name,
				requestId: request.requestId,
				again: request.again,
				input: request.input,
				paidBy: JSON.stringify(paidBy),
				at,
			});
			return run(
				prs.send(command).pipe(
					Effect.as<StartRunResult>("started"),
					Effect.catchTags({
						ReviewRequestHandled: () => Effect.succeed<StartRunResult>("duplicate-request"),
						ReviewExists: () => Effect.succeed<StartRunResult>("run-exists"),
						ReviewActive: () => Effect.succeed<StartRunResult>("run-active"),
					}),
				),
			);
		},
	};
}

/** Subscribe the pull request `pr` to Reviews on push, paid by `payer`; `null` ends the subscription. */
export function setReviewSubscription(prs: PullRequests, run: RunPromise, instance: InstanceId, pr: PullRequestRef, payer: string | null): Promise<void> {
	const pullRequest = objectKey(instance, `${pr.repo.owner}/${pr.repo.name}#${pr.number}`);
	return run(prs.send(new SetReviewSubscription({ pullRequest, payer }))).then(() => {});
}

/** The old record keys of the Review: `<pull request>/<what>`, and `<Run name or Check>/<what>`. */
const PULL_REQUEST_KEY = /^([^/#\s]+\/[^/#\s]+#\d+)\/(review-subscription|last-review|disproved\/(.+))$/;
const RUN_KEY = /^(([^/#\s]+\/[^/#\s]+#\d+)\/review\/([^/]+)(?:\/\d+)?)\/(findings|resolved|level|answered-at|newest)$/;

/**
 * The legacy reader of the Review: it answers the old record keys of the Review (the Findings and the resolved
 * threads of each Run, the level and the answer time of each Review Check, the newest Run of a head commit, the last
 * Review, the disproved threads and the Review subscription) from the typed state.
 */
export const reviewRecordsReader = legacyReader(
	Effect.gen(function* () {
		const prs = yield* PullRequest;
		const runs = yield* ReviewRun;
		return {
			name: "review",
			answers: (key: string) => PULL_REQUEST_KEY.test(key) || RUN_KEY.test(key),
			read: (instance: InstanceId, key: string) =>
				Effect.gen(function* () {
					const own = PULL_REQUEST_KEY.exec(key);
					if (own) {
						const review = (yield* prs.get(objectKey(instance, own[1]!))).review;
						if (own[2] === "review-subscription") return review?.subscription ?? null;
						if (own[2] === "last-review") return (review?.last ?? null) as Json;
						const comments = review?.disproved[own[3]!];
						return comments === undefined ? null : { comments };
					}
					const [, name, pullRequest, headSha, what] = RUN_KEY.exec(key)!;
					if (what === "findings") return findingsOfState(yield* runs.get(reviewRunId(instance, name!))) as unknown as Json;
					const review = (yield* prs.get(objectKey(instance, pullRequest!))).review;
					if (what === "resolved") return (review?.resolved[name!] as Json | undefined) ?? null;
					if (what === "newest") return review?.newest[headSha!] ?? null;
					const check = review?.checks[name!];
					return (what === "level" ? check?.level : check?.answeredAt) ?? null;
				}),
		};
	}),
);

/** The Review Run of an agent session key (`<Run name>/<agent key>` after the Instance id), when it is one. */
const REVIEW_SESSION = /^([^/#\s]+\/[^/#\s]+#\d+\/review\/[^/]+(?:\/\d+)?)\/((?:lens|verify|follow-up)\/.+)$/;

/** What the model of a Review agent session needs of its Run: the Payer, the Spend account, and where it reports a stop. */
export interface ReviewSessionRun {
	readonly name: string;
	readonly paidBy: PaidBy;
	/** The Review as the engine reads its account and roles. */
	readonly input: Pick<ReviewInput, "owner" | "repo" | "number" | "baseRef" | "level">;
	readonly stop: (stop: AgentStop) => Effect.Effect<void, unknown, RuntimeContext>;
	readonly refusePayment: Effect.Effect<void, unknown, RuntimeContext>;
}

/** The Review Run of the session `<Instance id>/<rest>`; `undefined` when the session belongs to no Review Run. */
export const reviewSessionRun = (
	clients: { readonly reviewRuns: ReviewRuns_; readonly sessionStops: Context.Service.Shape<typeof SessionStops> },
	instance: InstanceId,
	rest: string,
): Effect.Effect<ReviewSessionRun | undefined, unknown, RuntimeContext> =>
	Effect.gen(function* () {
		const match = REVIEW_SESSION.exec(rest);
		if (!match) return undefined;
		const state = yield* clients.reviewRuns.get(reviewRunId(instance, match[1]!));
		if (state.run === null) return undefined;
		const facts = state.run;
		const [owner = "", repo = ""] = facts.repo.split("/");
		const session = objectKey(instance, rest);
		return {
			name: facts.name,
			paidBy: JSON.parse(facts.paidBy) as PaidBy,
			input: { owner, repo, number: facts.number, level: facts.level, ...(facts.baseRef !== null && { baseRef: facts.baseRef }) },
			stop: (stop: AgentStop) => Effect.asVoid(clients.sessionStops.send(new StopSession({ session, stop }))),
			refusePayment: Effect.asVoid(clients.sessionStops.send(new RefuseSessionPayment({ session }))),
		};
	});

/** The spend account of a Review session, from its Run. */
export function reviewSessionAccount(steps: ReviewSteps, run: ReviewSessionRun): { account: SpendAccount; roles: readonly string[] } {
	const input = { ...run.input, title: "", body: "", headSha: "", reuse: false } as ReviewInput;
	return { account: steps.account(input), roles: steps.roles(input) };
}

/** What the live view reads of a Review Run: its row, its Payer, its agents and their stops. */
export interface SagaRunView {
	readonly row: RunRow;
	readonly paidBy: PaidBy;
	readonly agents: readonly LiveAgent[];
	readonly stops: Readonly<Record<string, AgentStop>>;
}

/** Reads the Review Runs for the live view of the dashboard. */
export const reviewRunView = (
	clients: {
		readonly reviewRuns: ReviewRuns_;
		readonly runAgents: Context.Service.Shape<typeof RunAgents>;
		readonly sessionStops: Context.Service.Shape<typeof SessionStops>;
	},
	instance: InstanceId,
	name: string,
): Effect.Effect<SagaRunView | undefined, unknown, RuntimeContext> =>
	Effect.gen(function* () {
		if (!isReviewRun(name)) return undefined;
		const id = reviewRunId(instance, name);
		const state = yield* clients.reviewRuns.get(id);
		if (state.run === null) return undefined;
		const facts = state.run;
		const agents: LiveAgent[] = [];
		const stops: Record<string, AgentStop> = {};
		for (const agent of (yield* clients.runAgents.get(id)).agents) {
			if (agents.some((a) => a.key === agent.key)) continue;
			const ask = { role: agent.role, output: { name: agent.output }, ...(agent.checkout !== null && { checkout: agent.checkout }) };
			agents.push({ run: name, key: agent.key, role: agent.role, ask } as LiveAgent);
			const told = yield* clients.sessionStops.get(objectKey(instance, `${name}/${agent.key}`));
			if (told.stop !== null) stops[agent.key] = told.stop;
		}
		return { row: reviewRunRow(id, state)!, paidBy: JSON.parse(facts.paidBy) as PaidBy, agents, stops };
	});

/** The Run list row of a Review Run aggregate; `undefined` before it opened. */
export function reviewRunRow(id: string, state: ReviewRunState): RunRow | undefined {
	const facts = state.run;
	if (facts === null) return undefined;
	const status = state.status !== "Ended" ? ("running" as const) : state.outcome === "done" ? ("completed" as const) : (state.outcome ?? "failed");
	return {
		kind: REVIEW_KIND,
		owner: id,
		status,
		paidBy: JSON.parse(facts.paidBy),
		repo: facts.repo,
		pullRequest: facts.number,
		headSha: facts.headSha,
		agent: "review",
		...(facts.startedAt !== null && { startedAt: facts.startedAt }),
		...(state.endedAt !== null && { endedAt: state.endedAt }),
	};
}

/** The Layers of the Review Run on the Domain model: the saga, and the policy that starts it. */
export const reviewRunLayers = Layer.mergeAll(ReviewRunSagaLive, ReviewRunsLive);

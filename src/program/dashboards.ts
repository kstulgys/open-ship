// The dashboard of each Instance on the Instance program: the pages, GitHub sign-in or proxy sign-in, "My AI
// subscription" and the live view of a Run. It is built once for each Instance whose Instance config turns it on, over
// the Runs, the Spend and the Personal sign-ins of the Domain model.
import { createGitHubSignIn } from "../forge/github-sign-in.ts";
import { type Dashboard, createDashboard } from "../dashboard/dashboard.ts";
import { personalFallback } from "../instance-config/instance-config.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { InstanceId } from "./instance-id.ts";
import { sessionKeyOf } from "./instance-store.ts";
import { InstanceRuntimes, LateDomain, ProgramOptions } from "./review-program.ts";
import { ReviewAgents } from "./review-agents.ts";
import { programRuns } from "./run-views.ts";
import { reviewRunView } from "./review-saga.ts";
import { StewardAgents } from "./steward-agent.ts";
import { stewardSetupScripts } from "./steward-work.ts";

/** The dashboard of each Instance; `undefined` for an Instance whose Instance config has no `dashboard`. */
export class Dashboards extends Context.Service<
	Dashboards,
	{
		readonly of: (instance: InstanceId) => Effect.Effect<Dashboard | undefined, unknown>;
		/** Close every live view, as a stop does. The HTTP server closes them first, so it does not wait for them. */
		readonly close: Effect.Effect<void>;
	}
>()("open-ship/Dashboards") {}

export const dashboardsLive = Layer.effect(
	Dashboards,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		const options = yield* ProgramOptions;
		const late = yield* LateDomain;
		const agents = yield* ReviewAgents;
		const steward = yield* StewardAgents;
		const built = new Map<InstanceId, Promise<Dashboard | undefined>>();
		// A stop closes every live view: a client connects again and gets the current view.
		const close = Effect.promise(async () => {
			const dashboards = [...built.values()];
			built.clear();
			for (const dashboard of dashboards) await (await dashboard.catch(() => undefined))?.close();
		});
		yield* Effect.addFinalizer(() => close);
		const build = async (instance: InstanceId, runtime: Effect.Success<ReturnType<typeof runtimes.of>>) => {
			const { config, forge, models, spend } = runtime;
			if (!config.dashboard) return undefined;
			const clients = await late.clients;
			const { instances, run, runList, stewardSessions, classifierRuns } = clients;
			return createDashboard({
				settings: config.dashboard,
				sessionKey: sessionKeyOf({ instance, instances, run }),
				repos: config.repos,
				forge,
				signIn: options.signIn?.(instance, config) ?? createGitHubSignIn(config.github),
				runs: programRuns({
					instance,
					runList,
					reviews: runtime.reviews,
					setupScripts: (runName) => stewardSetupScripts(stewardSessions, run, instance, runName),
					agents,
					steward,
					stewardSessions,
					classifierRuns,
					run,
					models,
					sagaRun: (name) => run(reviewRunView(clients, instance, name)),
				}),
				spend: () => spend.read({ all: true }),
				log: options.log,
				...(models.personalSignIns &&
					config.personalSignIns && {
						personal: { signIns: models.personalSignIns, ...personalFallback(config.personalSignIns) },
					}),
				...(options.clock && { clock: options.clock }),
			});
		};
		return {
			close,
			of: (instance) =>
				Effect.gen(function* () {
					const runtime = yield* runtimes.of(instance);
					let dashboard = built.get(instance);
					if (dashboard === undefined) {
						dashboard = build(instance, runtime);
						built.set(instance, dashboard);
						// A dashboard that did not build is built again at the next request.
						dashboard.catch(() => built.delete(instance));
					}
					const ready = dashboard;
					return yield* Effect.tryPromise({ try: () => ready, catch: (error) => error });
				}),
		};
	}),
);

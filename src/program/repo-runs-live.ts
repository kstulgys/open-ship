// The settings of the Runs of the Repo on the Instance program: each one comes from the Instance config of its Instance,
// as the Instance runtimes built it.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { repoConfigCheckOptions } from "../instance-config/instance-config.ts";
import { RepoRunSettings } from "./repo-runs.ts";
import { InstanceRuntimes } from "./review-program.ts";

export const repoRunSettingsLive = Layer.effect(
	RepoRunSettings,
	Effect.gen(function* () {
		const runtimes = yield* InstanceRuntimes;
		return {
			of: (instance) =>
				Effect.map(runtimes.of(instance), ({ config, log }) => ({
					configCheck: repoConfigCheckOptions(config.sandbox),
					approvals: config.agents.approvals,
					defaultPolicy: config.defaultPolicy,
					log,
				})),
		};
	}),
);

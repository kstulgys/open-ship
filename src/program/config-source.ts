// Where an Instance gets its Instance config and its secrets. A self-hosted Instance stack reads one config file (or
// OPEN_SHIP_CONFIG_YAML) and the environment, and serves one Instance. An Instance stack that serves many Instances
// (Open Ship Cloud) gives each one its own config and secrets, by its Instance id.
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { openSetupState, readSetupState, type SetupState } from "../forge/setup-page.ts";
import { type Env, type InstanceConfig, InstanceConfigError, loadInstanceConfig, type StoredGitHubApp } from "../instance-config/instance-config.ts";
import { type InstanceId, SELF_HOSTED } from "./instance-id.ts";

/**
 * An Instance as its config source gives it: ready to work, or in setup state because its Instance config gives no GitHub
 * App. In setup state, the Instance program looks for the app that the setup page keeps in the Instance aggregate:
 * `signInKey` opens it, and `withApp` gives the Instance config with it.
 */
export type LoadedInstance =
	| { readonly kind: "ready"; readonly config: InstanceConfig }
	| {
			readonly kind: "setup";
			readonly setup: SetupState;
			/** The variable that holds the sign-in key, and its value when it is set. */
			readonly signInKey: { readonly env: string; readonly value: string | undefined };
			/** The Instance config with `app` as its GitHub App. Rejects with `InstanceConfigError` when the config is not valid. */
			readonly withApp: (app: StoredGitHubApp) => Promise<InstanceConfig>;
	  };

/** The Instance stack has no Instance with this id. */
export class UnknownInstance extends Data.TaggedError("UnknownInstance")<{ readonly instance: string }> {}

export class InstanceConfigSource extends Context.Service<
	InstanceConfigSource,
	{
		/** The Instance that serves a GitHub App installation, or none when no Instance on this stack serves it. */
		readonly byInstallation: (installationId: number | undefined) => Effect.Effect<Option.Option<InstanceId>>;
		/** The Instance whose pages a request to this host name reads, such as the setup page and the health check. */
		readonly byHost: (host: string) => Effect.Effect<Option.Option<InstanceId>>;
		/** The Instance config and secrets of an Instance, or its setup state. */
		readonly load: (instance: InstanceId) => Effect.Effect<LoadedInstance, UnknownInstance>;
		/** Runs once the program serves at `url`. The self-host source then logs the setup URL. */
		readonly started: (url: string) => Effect.Effect<void>;
		/**
		 * The Instances that the program builds as it starts, so that an Instance config with a broken Model role stops
		 * the start. Default: none.
		 */
		readonly startup?: ReadonlyArray<InstanceId>;
	}
>()("open-ship/InstanceConfigSource") {}

export interface SelfHostOptions {
	/** The Instance config file. `OPEN_SHIP_CONFIG_YAML` in `env` wins over it. */
	readonly configPath: string;
	readonly env: Env;
	readonly log: (message: string) => void;
}

/**
 * The source of a self-hosted Instance stack: one Instance, `SELF_HOSTED`, which serves every installation and every
 * host name. It reads the Instance config once, as the Instance starts, and fails with the `InstanceConfigError` that a
 * check of the config gives. With no GitHub App and no token broker, the Instance is in setup
 * state, and the source keeps the Setup token in the data folder. The Instance program then ends setup state when the
 * Instance aggregate has a GitHub App.
 */
export const selfHostConfigSource = (options: SelfHostOptions): Layer.Layer<InstanceConfigSource, InstanceConfigError> =>
	Layer.effect(
		InstanceConfigSource,
		Effect.gen(function* () {
			const loaded = yield* Effect.tryPromise({ try: () => loadInstance(options), catch: (error) => error }).pipe(
				Effect.catch((error) => (error instanceof InstanceConfigError ? Effect.fail(error) : Effect.die(error))),
			);
			const only = Effect.succeed(Option.some(SELF_HOSTED));
			return {
				byInstallation: () => only,
				byHost: () => only,
				load: (instance) => (instance === SELF_HOSTED ? Effect.succeed(loaded) : Effect.fail(new UnknownInstance({ instance }))),
				started: (url) => Effect.sync(() => (loaded.kind === "setup" ? options.log(loaded.setup.notice(url)) : undefined)),
				startup: loaded.kind === "ready" ? [SELF_HOSTED] : [],
			};
		}),
	);

/**
 * The source of a caller that serves no Instance, such as `import-0.3 --instance` on a shared Instance stack: it knows no
 * Instance and loads no Instance config. The caller reaches the Durable Objects of an Instance through the gateway, and
 * the nodes that host the objects load the Instance config.
 */
export const noInstanceConfigs: Layer.Layer<InstanceConfigSource> = Layer.succeed(InstanceConfigSource, {
	byInstallation: () => Effect.succeed(Option.none()),
	byHost: () => Effect.succeed(Option.none()),
	load: (instance) => Effect.fail(new UnknownInstance({ instance })),
	started: () => Effect.void,
});

/**
 * An Instance as the Instance config at `configPath` (or in `OPEN_SHIP_CONFIG_YAML` of `env`) and the secrets in `env`
 * give it: ready, or in setup state with the sign-in key and `withApp` filled in. A config source that reads the config
 * from elsewhere, such as the Control plane of Open Ship Cloud, gives the YAML in `OPEN_SHIP_CONFIG_YAML`. Rejects with
 * `InstanceConfigError` when the config is not valid.
 */
export async function loadInstance(options: SelfHostOptions): Promise<LoadedInstance> {
	const settings = await readSetupState(options.configPath, options.env);
	if (settings) {
		return {
			kind: "setup",
			setup: await openSetupState(settings, { log: options.log }),
			signInKey: settings.signInKey,
			withApp: (app) => loadInstanceConfig(options.configPath, options.env, { storedApp: app }),
		};
	}
	return { kind: "ready", config: await loadInstanceConfig(options.configPath, options.env) };
}

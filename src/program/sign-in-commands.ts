// The Operator commands on the Instance aggregate: `personal-sign-ins list` and `personal-sign-ins remove` read and
// write the Personal sign-ins, and `open-ship login` stores a Subscription sign-in, with the device ID of the Instance.
// The commands that read the Instance config read the GitHub App of the setup page here too. They reach the aggregate
// through any host that gives its client: the in-memory host of the tests, or the Rivet gateway of an Instance stack.
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import type { InstanceConfig } from "../instance-config/instance-config.ts";
import { PersonalSignInRecords } from "../models/personal-sign-ins.ts";
import { type CommandOutput, listPersonalSignInsCommand, removePersonalSignInCommand, type SignInStoreOf } from "../operator-commands.ts";
import { InstanceAggregate } from "./instance-aggregate.ts";
import type { InstanceId } from "./instance-id.ts";
import { deviceIdOf, githubAppStore, signInRecords, subscriptionSignInStore } from "./instance-store.ts";
import type { SignInStore } from "../models/sign-in-store.ts";
import type { StoredGitHubApp } from "../instance-config/instance-config.ts";

/** What the command does: list every Personal sign-in, or remove the one of a login. */
export type SignInCommand = { readonly action: "list" } | { readonly action: "remove"; readonly login: string };

/** Run `personal-sign-ins list` or `remove` on the Personal sign-ins of `instance`, and give what it prints. */
export const personalSignInsCommand = (options: { readonly instance: InstanceId; readonly config: InstanceConfig; readonly command: SignInCommand }) =>
	Effect.gen(function* () {
		const instances = yield* InstanceAggregate;
		const context = yield* Effect.context<RuntimeContext>();
		const run = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Effect.runPromiseWith(context)(effect);
		const store: SignInStoreOf = (secret) => new PersonalSignInRecords(signInRecords({ instance: options.instance, instances, run }), secret);
		const { config, command } = options;
		return yield* Effect.promise(
			(): Promise<CommandOutput> =>
				command.action === "list" ? listPersonalSignInsCommand(config, store) : removePersonalSignInCommand(config, command.login, store),
		);
	});

/** The device ID of `instance`, which some sign-in flows of `open-ship login` send: the one in its Instance aggregate. */
export const instanceDeviceId = (instance: InstanceId) =>
	Effect.gen(function* () {
		const instances = yield* InstanceAggregate;
		const context = yield* Effect.context<RuntimeContext>();
		const run = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Effect.runPromiseWith(context)(effect);
		return yield* Effect.promise(deviceIdOf({ instance, instances, run }));
	});

/** The Subscription sign-ins of `instance` in its Instance aggregate, given the sign-in key: where `open-ship login` stores them. */
export const subscriptionSignInsOf = (instance: InstanceId) =>
	Effect.gen(function* () {
		const instances = yield* InstanceAggregate;
		const context = yield* Effect.context<RuntimeContext>();
		const run = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Effect.runPromiseWith(context)(effect);
		return (secret: string): SignInStore => subscriptionSignInStore({ instance, instances, run }, secret);
	});

/** The GitHub App that the setup page kept for `instance`, opened with `secret`, the sign-in key; `undefined` when there is none. */
export const storedGitHubApp = (instance: InstanceId, secret: string) =>
	Effect.gen(function* () {
		const instances = yield* InstanceAggregate;
		const context = yield* Effect.context<RuntimeContext>();
		const run = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Effect.runPromiseWith(context)(effect);
		return yield* Effect.tryPromise((): Promise<StoredGitHubApp | undefined> => githubAppStore({ instance, instances, run }, secret).read());
	});

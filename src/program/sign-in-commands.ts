// The Operator commands `personal-sign-ins list` and `personal-sign-ins remove` on the Instance program. They read and
// write the Personal sign-ins in the Instance aggregate, through any host that gives its client: the in-memory host of
// the tests, or the Rivet gateway of an Instance stack. `open-ship login` gets the device ID of the Instance here too.
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import type { InstanceConfig } from "../instance-config/instance-config.ts";
import { PersonalSignInRecords } from "../models/personal-sign-ins.ts";
import { type CommandOutput, listPersonalSignInsCommand, removePersonalSignInCommand, type SignInStoreOf } from "../operator-commands.ts";
import { InstanceAggregate } from "./instance-aggregate.ts";
import type { InstanceId } from "./instance-id.ts";
import { deviceIdOf, signInRecords } from "./instance-store.ts";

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

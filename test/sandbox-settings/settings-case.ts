// What the Sandbox settings suite (test/sandbox-settings.test.ts) needs from one Sandbox backend. Each backend has its
// own file in this folder that exports `settingsCase`, and the suite runs every file it finds here. A case gives the
// Instance config keys and texts of its backend as an Operator writes and reads them.
import { expect } from "vitest";
import { TestInstance, type TestInstanceOptions } from "../harness/test-instance.ts";

export interface SettingsCase {
	/** The backend name, as `sandbox.backend` takes it. */
	readonly backend: string;
	/** The `sandbox` keys of a minimal valid Instance config on the backend, other than `backend`. */
	readonly keys: Readonly<Record<string, unknown>>;
	/** The variables that the minimal config needs in the Instance environment. */
	readonly env: Readonly<Record<string, string>>;
	/** The backend line of `check-config` for the minimal config, before ": not checked (--skip-sandbox)". */
	readonly backendLine: string;
	/** The `steward.sandbox_size` line of `check-config`. */
	readonly sizeLine: string;
	/**
	 * What a Sandbox environment starts from in `check-config`: the text of the default environment, and the key that
	 * sets it with a value and its text, when the backend reads one.
	 */
	readonly startsFrom: {
		readonly shows: string;
		readonly custom?: { readonly key: string; readonly value: string; readonly shows: string };
	};
	/** The start-from keys that the backend does not read, each with the text after "<path>: ". */
	readonly unreadStartsFrom: readonly { readonly key: string; readonly message: string }[];
	/** Configs that miss a required key or set no secret variable, each with its refusal. */
	readonly missing: readonly {
		readonly keys: Readonly<Record<string, unknown>>;
		readonly env?: Readonly<Record<string, string | undefined>>;
		readonly message: string;
	}[];
	/** The `sandbox` keys that only this backend reads, each with a value. */
	readonly ownedKeys: Readonly<Record<string, unknown>>;
	/** What sets the size of a Sandbox when the backend refuses `memory` and `cpus`; `undefined` when it does not. */
	readonly sizedBy: string | undefined;
	/**
	 * The variables of the backend's own secrets or daemon settings, with what each holds. `keys`: the `sandbox` keys
	 * that give the variable a custom name.
	 */
	readonly secrets: readonly { readonly name: string; readonly what: string; readonly keys?: Readonly<Record<string, unknown>> }[];
	/** Parts of the warnings that `serve` logs and `check-config` prints for an environment with `network: off`. */
	readonly warnings: readonly string[];
}

/** An Instance config on the backend of `settings` with these extra `sandbox` keys and variables. */
export function on(
	settings: SettingsCase,
	keys: Readonly<Record<string, unknown>> = {},
	env: Readonly<Record<string, string | undefined>> = {},
): TestInstanceOptions {
	return { config: (c) => (c.sandbox = { backend: settings.backend, ...settings.keys, ...keys }), env: { ...settings.env, ...env } };
}

/** `serve` and `check-config` both refuse the Instance config with `message`. */
export async function expectRefused(options: TestInstanceOptions, message: string): Promise<void> {
	await expect(TestInstance.start(options)).rejects.toThrow(message);
	const instance = await TestInstance.start({ ...options, boot: false });
	try {
		await expect(instance.checkConfigOutput()).rejects.toThrow(message);
	} finally {
		await instance.close();
	}
}

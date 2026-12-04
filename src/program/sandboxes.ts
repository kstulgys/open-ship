// The Sandboxes of the Instance program. A Steward round works in a Sandbox of the backend that the Instance config
// names. The round's coding tools reach that Sandbox through an `AI.Sandboxes` Layer: the Layer finds the round's spec
// (the backend and the Sandbox environment with its values) by the Sandbox key, and opens the Sandbox with the Sandbox
// lifecycle (create, open, destroy and the retry of a create at the Sandbox limit), as the old runtime did.
//
// The Sandbox never gets the Forge token, an Instance secret or a model Credential (ADR 0003, ADR 0005): each command
// gets the fixed variables of its backend and the variables of its Sandbox environment, and nothing else.
//
// Every backend here is an Open Ship driver, e2b too. Alchemy's E2B Layer (`@alchemy.run/ai/E2B`) fails the Sandbox
// Layer contract suite (test/sandbox-layer.test.ts): its `open` creates a Sandbox for a key that no round created, it
// cannot turn the network off, its handle gives the coding tools no pi-env daemon, and it takes its template from a
// deploy, while the Instance config names an E2B template for each Sandbox environment.
import { type SandboxHandle, Sandboxes } from "@alchemy.run/ai/Sandbox";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Clock } from "../durable/durable.ts";
import type { InstanceConfig, SandboxEnvironment } from "../instance-config/instance-config.ts";
import { sandboxLifecycle } from "../sandbox/lifecycle.ts";
import { createSandboxBackend, type ExecTarget, type Sandbox, type SandboxBackend } from "../sandbox/sandbox.ts";
import type { SandboxDriver } from "../sandbox/sandbox-parts.ts";
import type { InstanceId } from "./instance-id.ts";

/** The Sandbox backend of each Instance, with the Sandbox lifecycle around its driver. */
export class SandboxBackends extends Context.Service<
	SandboxBackends,
	{ readonly of: (instance: InstanceId, config: InstanceConfig) => SandboxBackend }
>()("open-ship/SandboxBackends") {}

/**
 * The backend that the Instance config of each Instance names: docker, local, e2b, sprites or remote. `clock` times the
 * waits of a create that the Sandbox service refuses with 429; the default is the system clock. Tests give the Instance
 * clock, which they move forward.
 */
export const configuredSandboxBackends = (clock?: Clock): Layer.Layer<SandboxBackends> =>
	Layer.sync(SandboxBackends, () => {
		const built = new Map<InstanceId, SandboxBackend>();
		return {
			of(instance, config) {
				let backend = built.get(instance);
				if (backend === undefined) {
					backend = createSandboxBackend(config.sandbox, config.dataDir, clock);
					built.set(instance, backend);
				}
				return backend;
			},
		};
	});

/**
 * Every Instance gets the backend of one Sandbox driver, whatever its Instance config names. Tests give the in-memory
 * Sandbox platform here.
 */
export const driverSandboxBackends = (driver: () => SandboxDriver): Layer.Layer<SandboxBackends> =>
	Layer.sync(SandboxBackends, () => {
		const backend = sandboxLifecycle(driver());
		return { of: () => backend };
	});

/** What the `AI.Sandboxes` Layer needs to open the Sandbox of a key: the backend and the Sandbox environment of the round. */
export interface RoundSpec {
	readonly backend: SandboxBackend;
	readonly environment: SandboxEnvironment;
}

/** The spec of each round Sandbox, by its key (the Sandbox id). A tool call puts the spec of its round before it opens one. */
export class RoundSpecs extends Context.Service<
	RoundSpecs,
	{ readonly put: (key: string, spec: RoundSpec) => void; readonly get: (key: string) => RoundSpec | undefined }
>()("open-ship/RoundSpecs") {}

export const roundSpecsLive: Layer.Layer<RoundSpecs> = Layer.sync(RoundSpecs, () => {
	const specs = new Map<string, RoundSpec>();
	return { put: (key, spec) => void specs.set(key, spec), get: (key) => specs.get(key) };
});

/** The key of the ExecTarget that a handle of an Open Ship Sandbox carries: how the pi coding tools reach the Sandbox. */
export const EXEC_TARGET = "~open-ship/ExecTarget" as const;

/** A handle of an Open Ship Sandbox: its commands, and the ExecTarget of the coding tools. */
export type OpenShipSandboxHandle = SandboxHandle & { readonly [EXEC_TARGET]: ExecTarget };

/** An Open Ship Sandbox as an `AI.Sandboxes` handle. A command runs in the checkout, with the variables of the Sandbox. */
export function handleOf(sandbox: Sandbox): OpenShipSandboxHandle {
	return {
		[EXEC_TARGET]: sandbox.target,
		exec: (command) =>
			Effect.tryPromise(() => sandbox.run(typeof command === "string" ? ["sh", "-c", command] : (command as readonly string[]))),
		start: () => Effect.die(new Error("An Open Ship Sandbox runs commands to completion only")),
	};
}

/**
 * `AI.Sandboxes` over the Open Ship Sandbox backends. `open` opens the ready Sandbox of the key with the Sandbox
 * environment of its round spec; it does not create one, because a round creates its Sandbox with the code of the pull
 * request first. `suspend` does nothing: a round Sandbox lives for one round. `remove` destroys the Sandbox.
 */
export const roundSandboxesLive: Layer.Layer<Sandboxes, never, RoundSpecs> = Layer.effect(
	Sandboxes,
	Effect.gen(function* () {
		const specs = yield* RoundSpecs;
		const specOf = (key: string) =>
			Effect.suspend(() => {
				const spec = specs.get(key);
				return spec === undefined ? Effect.fail(new Error(`No round spec for the Sandbox ${key}`)) : Effect.succeed(spec);
			});
		return {
			open: (key) =>
				Effect.gen(function* () {
					const { backend, environment } = yield* specOf(key);
					const sandbox = yield* Effect.tryPromise(() => backend.open(key, environment));
					if (sandbox === undefined) return yield* Effect.fail(new Error(`The Sandbox ${key} does not exist`));
					return handleOf(sandbox);
				}),
			suspend: () => Effect.void,
			remove: (key) => Effect.flatMap(specOf(key), ({ backend }) => Effect.tryPromise(() => backend.destroy(key))),
		};
	}),
);

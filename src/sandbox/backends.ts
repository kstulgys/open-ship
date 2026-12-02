// The list of Sandbox backends: one backend definition for each, by name. The Instance config reader, `check-config`,
// the Instance wiring and the Sandbox factory find a backend only here. The definitions import no Instance config
// module at run time, so the Instance config reader can import this list with no cycle.
import type { SandboxBackendName } from "../instance-config/instance-config.ts";
import { dockerDefinition } from "./docker.ts";
import { e2bDefinition } from "./e2b.ts";
import { localDefinition } from "./local.ts";
import { remoteDefinition } from "./remote.ts";
import type { SandboxBackendDefinition } from "./sandbox-parts.ts";
import { spritesDefinition } from "./sprites.ts";

/** The definition of each Sandbox backend, in the order that the error text of `sandbox.backend` names them. */
export const SANDBOX_BACKEND_DEFINITIONS: { readonly [B in SandboxBackendName]: SandboxBackendDefinition<B> } = {
	docker: dockerDefinition,
	local: localDefinition,
	e2b: e2bDefinition,
	sprites: spritesDefinition,
	remote: remoteDefinition,
};

/** The definition of the backend `name`. */
export function backendDefinition(name: SandboxBackendName): SandboxBackendDefinition {
	return SANDBOX_BACKEND_DEFINITIONS[name];
}

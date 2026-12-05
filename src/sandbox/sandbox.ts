// The Sandbox module: the isolated workspace where a Steward session runs commands on a copy of a pull request branch.
// A Sandbox gets code as a git bundle and gives new commits back as a git bundle, so it never needs the Forge token.
// Every command runs with a fixed, small environment plus the variables that its Sandbox environment names; the
// Instance config refuses an environment that names one of the Instance's own secrets (ADR 0005).
//
// The factory takes the Sandbox driver from the definition of the backend (backends.ts) and wraps it in the Sandbox
// lifecycle (lifecycle.ts), so every backend creates, opens, destroys and checks a Sandbox the same way.
import type { Clock } from "../durable/durable.ts";
import type { SandboxSettings } from "../instance-config/instance-config.ts";
import { backendDefinition } from "./backends.ts";
import { sandboxLifecycle } from "./lifecycle.ts";
import type { SandboxBackend } from "./sandbox-parts.ts";

export type { ExecTarget, RunResult, Sandbox, SandboxBackend, SandboxRequestSize, SandboxSpec } from "./sandbox-parts.ts";

export function createSandboxBackend(settings: SandboxSettings, dataDir: string, clock?: Clock): SandboxBackend {
	return sandboxLifecycle(backendDefinition(settings.backend).driver(settings, dataDir, clock));
}

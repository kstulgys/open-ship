// The Sandbox module: the isolated workspace where a Steward session runs commands on a copy of a pull request branch.
// A Sandbox gets code as a git bundle and gives new commits back as a git bundle, so it never needs the Forge token.
// Every command runs with a fixed, small environment plus the variables that its Sandbox environment names; the
// Instance config refuses an environment that names one of the Instance's own secrets (ADR 0005).
//
// The factory picks the Sandbox driver of the backend and wraps it in the Sandbox lifecycle (lifecycle.ts), so every
// backend creates, opens, destroys and checks a Sandbox the same way.
import { join } from "node:path";
import type { Clock } from "../durable/durable.ts";
import type { SandboxSettings } from "../instance-config/instance-config.ts";
import { dockerDriver } from "./docker.ts";
import { sandboxLifecycle } from "./lifecycle.ts";
import { e2bDriver } from "./e2b.ts";
import { localDriver } from "./local.ts";
import { remoteDriver } from "./remote.ts";
import type { SandboxBackend } from "./sandbox-parts.ts";
import { spritesDriver } from "./sprites.ts";

export type { ExecTarget, RunResult, Sandbox, SandboxBackend, SandboxRequestSize, SandboxSpec } from "./sandbox-parts.ts";

export function createSandboxBackend(settings: SandboxSettings, dataDir: string, clock?: Clock): SandboxBackend {
	switch (settings.backend) {
		case "docker":
			return sandboxLifecycle(dockerDriver(settings, dataDir));
		case "e2b":
			return sandboxLifecycle(e2bDriver(settings, dataDir));
		case "sprites":
			return sandboxLifecycle(spritesDriver(settings, dataDir));
		case "remote":
			return sandboxLifecycle(remoteDriver(settings, dataDir, clock));
		case "local":
			return sandboxLifecycle(localDriver(join(dataDir, "sandboxes")));
	}
}

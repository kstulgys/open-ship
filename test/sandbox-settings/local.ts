// The local backend: no isolation, so the Instance config must allow it. It reads the image key of the docker backend
// and ignores it, and accepts `memory` and `cpus`, so one Instance config works on both backends.
import type { SettingsCase } from "./settings-case.ts";

export const settingsCase: SettingsCase = {
	backend: "local",
	keys: { allow_unsafe_local: true, memory: "2g", cpus: 1 },
	env: {},
	backendLine: "Sandbox backend local",
	sizeLine: "Repo config key steward.sandbox_size: only the remote backend reads it; on the local backend it has no effect",
	startsFrom: { shows: "image node:22-bookworm", custom: { key: "image", value: "acme/ci:2", shows: "image acme/ci:2" } },
	unreadStartsFrom: [
		{ key: "template", message: "applies only to the e2b backend; on the docker backend a Sandbox environment names an image" },
	],
	missing: [
		{
			keys: { allow_unsafe_local: false },
			message:
				"sandbox.backend: local runs model commands on this host with no isolation; set sandbox.allow_unsafe_local: true to use it (development and tests only)",
		},
	],
	ownedKeys: {},
	sizedBy: undefined,
	secrets: [],
	warnings: [
		"WARNING: sandbox.backend is local. Steward sessions run model commands on this host as the Instance user, with no isolation.",
		"Use the docker backend outside development and tests.",
		"WARNING: The local backend cannot turn the network off (Sandbox environment ci). Its commands keep the network of the host.",
	],
};

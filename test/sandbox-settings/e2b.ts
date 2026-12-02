// The e2b backend: the E2B API key, an optional E2B domain and the E2B template of each Sandbox environment (ADR 0006).
// The backend checks on the fake E2B SDK are in test/e2b-sandboxes.test.ts.
import type { SettingsCase } from "./settings-case.ts";

const DOMAIN = "e2b.example.com";
const KEY = "the E2B API key";

export const settingsCase: SettingsCase = {
	backend: "e2b",
	keys: { e2b: { domain: DOMAIN } },
	env: { E2B_API_KEY: "e2b_not_a_real_key" },
	backendLine: `Sandbox backend e2b on ${DOMAIN}`,
	sizeLine: "Repo config key steward.sandbox_size: only the remote backend reads it; on the e2b backend it has no effect",
	startsFrom: { shows: "template base", custom: { key: "template", value: "open-ship-ci", shows: "template open-ship-ci" } },
	unreadStartsFrom: [
		{ key: "image", message: "applies only to the docker backend; on the e2b backend a Sandbox environment names a template" },
	],
	missing: [
		{ keys: {}, env: { E2B_API_KEY: undefined }, message: "sandbox.e2b.api_key_env: the environment variable E2B_API_KEY is not set" },
		{
			keys: { e2b: { api_key_env: "TEAM_E2B_KEY" } },
			message: "sandbox.e2b.api_key_env: the environment variable TEAM_E2B_KEY is not set",
		},
	],
	ownedKeys: { e2b: { domain: DOMAIN } },
	sizedBy: "the E2B template sets it",
	secrets: [
		{ name: "E2B_API_KEY", what: KEY },
		{ name: "TEAM_E2B_KEY", what: KEY, keys: { e2b: { api_key_env: "TEAM_E2B_KEY" } } },
	],
	warnings: [],
};

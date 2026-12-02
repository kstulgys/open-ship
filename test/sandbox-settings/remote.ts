// The remote backend: the URL of the Sandbox service and the variable of its token. A Sandbox environment has no image
// or template, and the service sets the size of each Sandbox. The backend check and the protocol calls on the fake
// Sandbox service are in test/remote-backend.test.ts.
import type { SettingsCase } from "./settings-case.ts";

const URL = "https://sandboxes.example.com";
const NO_IMAGE = "on the remote backend a Sandbox environment has no image, and its setup script prepares the Sandbox";
const TOKEN = "the remote Sandbox token";

export const settingsCase: SettingsCase = {
	backend: "remote",
	keys: { remote: { url: URL } },
	env: { REMOTE_SANDBOX_TOKEN: "remote_not_a_real_token" },
	backendLine: `Sandbox backend remote on ${URL}`,
	sizeLine: "Repo config key steward.sandbox_size: the remote backend sends it to the Sandbox service as size",
	startsFrom: { shows: "base Sandbox of the service" },
	unreadStartsFrom: [
		{ key: "image", message: `applies only to the docker backend; ${NO_IMAGE}` },
		{ key: "template", message: `applies only to the e2b backend; ${NO_IMAGE}` },
	],
	missing: [
		{ keys: { remote: {} }, message: "sandbox.remote.url: is required on the remote backend: the base URL of the Sandbox service" },
		{ keys: { remote: { url: "ftp://sandboxes.example.com" } }, message: "sandbox.remote.url: must be an http or https URL" },
		{
			keys: {},
			env: { REMOTE_SANDBOX_TOKEN: undefined },
			message: "sandbox.remote.token_env: the environment variable REMOTE_SANDBOX_TOKEN is not set",
		},
		{
			keys: { remote: { url: URL, token_env: "TEAM_SANDBOX_TOKEN" } },
			message: "sandbox.remote.token_env: the environment variable TEAM_SANDBOX_TOKEN is not set",
		},
	],
	ownedKeys: { remote: { url: URL } },
	sizedBy: "the Sandbox service sets the size of the Sandbox",
	secrets: [
		{ name: "REMOTE_SANDBOX_TOKEN", what: TOKEN },
		{ name: "TEAM_SANDBOX_TOKEN", what: TOKEN, keys: { remote: { url: URL, token_env: "TEAM_SANDBOX_TOKEN" } } },
	],
	warnings: [],
};

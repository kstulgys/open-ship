// The sprites backend: one Fly Sprite for each round, with no image and no size key. The Sprites token can start more
// Sprites on the Fly account, so no Sandbox environment may name it (ADR 0007). The backend checks on the fake Sprites
// API are in test/sprites-backend.test.ts.
import type { SettingsCase } from "./settings-case.ts";

const TOKEN = "sprites_not_a_real_token";
const NO_IMAGE = "on the sprites backend a Sandbox environment has no image, and its setup script prepares the Sprite";
const SPRITES_TOKEN = "the Sprites token";

export const settingsCase: SettingsCase = {
	backend: "sprites",
	keys: {},
	env: { SPRITES_TOKEN: TOKEN },
	backendLine: "Sandbox backend sprites",
	sizeLine: "Repo config key steward.sandbox_size: only the remote backend reads it; on the sprites backend it has no effect",
	startsFrom: { shows: "base Sprite" },
	unreadStartsFrom: [
		{ key: "image", message: `applies only to the docker backend; ${NO_IMAGE}` },
		{ key: "template", message: `applies only to the e2b backend; ${NO_IMAGE}` },
	],
	missing: [
		{ keys: {}, env: { SPRITES_TOKEN: undefined }, message: "sandbox.sprites.token_env: the environment variable SPRITES_TOKEN is not set" },
		{
			keys: { sprites: { token_env: "TEAM_SPRITES_TOKEN" } },
			message: "sandbox.sprites.token_env: the environment variable TEAM_SPRITES_TOKEN is not set",
		},
		{ keys: { sprites: { api_url: "ftp://sprites.example.com" } }, message: "sandbox.sprites.api_url: must be an http or https URL" },
	],
	ownedKeys: { sprites: { token_env: "SPRITES_TOKEN" } },
	sizedBy: "Fly sets the size of the Sprite",
	secrets: [
		{ name: "SPRITES_TOKEN", what: SPRITES_TOKEN },
		{ name: "TEAM_SPRITES_TOKEN", what: SPRITES_TOKEN, keys: { sprites: { token_env: "TEAM_SPRITES_TOKEN" } } },
	],
	warnings: [],
};

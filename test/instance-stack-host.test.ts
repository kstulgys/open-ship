// What an Instance stack reads from the deploy environment: which stages are protected, and which variables of the
// Instance config hold secrets that the stack copies to the server and the nodes.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { ENGINE_IMAGE } from "../src/stack/instance-pool.ts";
import { PI_ENV_PACKAGE, rivetCloudNodeDockerfile } from "../src/stack/node-pools.ts";
import { alchemyPoolHost } from "../src/stack/pool-host.js";
import { isProtectedStage, secretNames } from "../src/stack/host.ts";

describe("Protected stages", () => {
	it("protects prod and production when OPEN_SHIP_PROTECTED_STAGES is not set", () => {
		expect(["prod", "production", "dev", "smoke"].filter((stage) => isProtectedStage(stage, undefined))).toEqual(["prod", "production"]);
	});

	it("protects the stages that OPEN_SHIP_PROTECTED_STAGES lists, and only those", () => {
		expect(["prod", "live", "acme"].filter((stage) => isProtectedStage(stage, "live, acme"))).toEqual(["live", "acme"]);
		expect(isProtectedStage("prod", "none")).toBe(false);
	});
});

describe("The Rivet engine of the control plane", () => {
	// An engine of another version than rivetkit answers each node with HTTP 500, so no node connects to it.
	it("runs the engine image of the rivetkit version that the nodes run", async () => {
		const rivetkit = JSON.parse(await readFile(new URL("../node_modules/rivetkit/package.json", import.meta.url), "utf8"));
		expect(ENGINE_IMAGE).toBe(`rivetdev/engine:${rivetkit.version}`);
	});
});

describe("The nodes of a pool", () => {
	// A Sandbox backend copies the pi-env daemon into each Sandbox, and the bundle of the Instance program has none.
	it("on Rivet Cloud, install pi-env at the version of the deploy and name its folder in OPEN_SHIP_PI_ENV_PACKAGE", () => {
		const dockerfile = rivetCloudNodeDockerfile("3.1.2", "0.9.1");

		expect(dockerfile).toContain(`RUN bun add rivetkit@3.1.2 ${PI_ENV_PACKAGE}@0.9.1`);
		expect(dockerfile).toContain(`ENV OPEN_SHIP_PI_ENV_PACKAGE=/app/node_modules/${PI_ENV_PACKAGE}`);
		expect(dockerfile).toContain(". /etc/rivet-env");
	});

	// The pools load the helpers of Alchemy from the installed package, which is also where open-ship is a dependency.
	it("load the pool helpers of Alchemy from the installed @alchemy.run/rivet", async () => {
		const internal = await Effect.runPromise(alchemyPoolHost);

		expect([typeof internal.makePoolLayer, typeof internal.bundleNodes, typeof internal.secretNodeEnvironment]).toEqual(["function", "function", "function"]);
	});
});

describe("Secrets of the Instance config", () => {
	// The nodes open the GitHub App of the setup page and the Subscription sign-ins with the sign-in key.
	it("names each variable of the example Instance config, the default sign-in key, and the default variables of the Sandbox backends", async () => {
		const yaml = await readFile(new URL("../open-ship.example.yml", import.meta.url), "utf8");
		expect(secretNames(yaml)).toEqual([
			"ANTHROPIC_API_KEY",
			"E2B_API_KEY",
			"GITHUB_APP_PRIVATE_KEY",
			"GITHUB_WEBHOOK_SECRET",
			"OPEN_SHIP_SIGN_IN_KEY",
			"REMOTE_SANDBOX_TOKEN",
			"SPRITES_TOKEN",
		]);
	});

	it("names the variables of credentials, sign-in keys, Sandbox tokens and Sandbox secrets", () => {
		const yaml = [
			"credentials:",
			"  openai: { type: api_key, env: OPENAI_KEY }",
			"sign_in_key_env: SIGN_IN_KEY",
			"dashboard:",
			"  proxy_secret_env: PROXY_SECRET",
			"sandbox:",
			"  sprites: { token_env: MY_SPRITES }",
			"  repo_secrets: [NPM_TOKEN]",
			"  environments:",
			"    default: { secrets: [PYPI_TOKEN] }",
		].join("\n");
		expect(secretNames(yaml)).toEqual(expect.arrayContaining(["OPENAI_KEY", "SIGN_IN_KEY", "PROXY_SECRET", "MY_SPRITES", "NPM_TOKEN", "PYPI_TOKEN"]));
		expect(secretNames(yaml)).not.toContain("OPEN_SHIP_SIGN_IN_KEY");
	});
});

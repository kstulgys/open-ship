import { afterEach, describe, expect, it } from "vitest";
import { OpenAICompatibleServer } from "./harness/openai-compatible-server.ts";
import { RUNTIMES, TestInstance } from "./harness/test-instance.ts";

describe.each(RUNTIMES)("Instance config at boot (%s runtime)", (runtime) => {
	let instance: TestInstance | undefined;
	let modelServer: OpenAICompatibleServer | undefined;
	afterEach(async () => {
		await instance?.close();
		await modelServer?.close();
		instance = undefined;
		modelServer = undefined;
	});

	it("stops boot when the environment variable of an API key is not set", async () => {
		await expect(TestInstance.start({ runtime, env: { SCRIPTED_API_KEY: undefined } })).rejects.toThrow(
			"credentials.scripted.env: the environment variable SCRIPTED_API_KEY is not set",
		);
	});

	it("stops boot when the webhook secret is not set", async () => {
		await expect(TestInstance.start({ runtime, env: { GITHUB_WEBHOOK_SECRET: undefined } })).rejects.toThrow(
			"github.webhook_secret_env: the environment variable GITHUB_WEBHOOK_SECRET is not set",
		);
	});

	it("stops boot when the Sandbox backend is neither docker nor local", async () => {
		await expect(TestInstance.start({ runtime, config: (c) => (c.sandbox = { backend: "firecracker" }) })).rejects.toThrow(
			"sandbox.backend: must be one of: docker, local",
		);
	});

	it("stops boot on the local Sandbox backend unless the Instance config opts in to it", async () => {
		await expect(TestInstance.start({ runtime, config: (c) => (c.sandbox = { backend: "local" }) })).rejects.toThrow(
			"sandbox.backend: local runs model commands on this host with no isolation; set sandbox.allow_unsafe_local: true to use it",
		);
		await expect(
			TestInstance.start({ runtime, config: (c) => (c.sandbox = { backend: "local", allow_unsafe_local: "yes" }) }),
		).rejects.toThrow("sandbox.allow_unsafe_local: must be true or false");
	});

	it("stops boot when the dashboard names no organization or its client secret is not set", async () => {
		await expect(
			TestInstance.start({ runtime, config: (c) => (c.dashboard = { client_id: "Iv1.x", client_secret_env: "DASHBOARD_SECRET" }), env: { DASHBOARD_SECRET: "s" } }),
		).rejects.toThrow("dashboard.organization: must be a non-empty string");
		await expect(
			TestInstance.start({ runtime, config: (c) => (c.dashboard = { organization: "acme", client_id: "Iv1.x", client_secret_env: "DASHBOARD_SECRET" }) }),
		).rejects.toThrow("dashboard.client_secret_env: the environment variable DASHBOARD_SECRET is not set");
		await expect(
			TestInstance.start({
			runtime,
				config: (c) =>
					(c.dashboard = { organization: "acme", client_id: "Iv1.x", client_secret_env: "DASHBOARD_SECRET", public_url: "ship.example" }),
				env: { DASHBOARD_SECRET: "s" },
			}),
		).rejects.toThrow("dashboard.public_url: must be an http or https URL");
	});

	it("boots with a dashboard home URL with either sign-in, and stops boot when it is not an http or https URL", async () => {
		instance = await TestInstance.start({
			runtime,
			config: (c) =>
				(c.dashboard = { organization: "acme", client_id: "Iv1.x", client_secret_env: "DASHBOARD_SECRET", home_url: "https://example.com/acme" }),
			env: { DASHBOARD_SECRET: "s" },
		});
		await instance.close();
		instance = await TestInstance.start({
			runtime,
			config: (c) => (c.dashboard = { sign_in: "proxy", proxy_secret_env: "PROXY_SECRET", home_url: "http://home.example/acme" }),
			env: { PROXY_SECRET: "p" },
		});
		await instance.close();
		instance = undefined;
		for (const home_url of ["javascript:alert(1)", "example.com/acme", 42]) {
			await expect(
				TestInstance.start({
			runtime,
					config: (c) => (c.dashboard = { sign_in: "proxy", proxy_secret_env: "PROXY_SECRET", home_url }),
					env: { PROXY_SECRET: "p" },
				}),
			).rejects.toThrow(/dashboard\.home_url: must be/);
		}
	});

	it("stops boot when the Review level is not quick, standard or deep", async () => {
		await expect(TestInstance.start({ runtime, config: (c) => (c.review = { level: "fast" }) })).rejects.toThrow(
			"review.level: must be one of: quick, standard, deep",
		);
	});

	it("stops boot when the Instance Spend limit is not a number of US dollars", async () => {
		await expect(TestInstance.start({ runtime, config: (c) => (c.spend_limit = "100 USD") })).rejects.toThrow(
			"spend_limit: must be a number of US dollars, 0 or more",
		);
	});

	it("lists every problem of an invalid config, each with its key", async () => {
		const error = await TestInstance.start({
			runtime,
			config: (c) => {
				c.colour = "blue";
				delete c.model_roles.lens;
				c.model_roles.verifier = { provider: "scripted-lens", model: "scripted", credential: "missing" };
				c.repos = ["not a repo"];
			},
		}).catch((e: unknown) => e as Error);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toMatch(/^Invalid Instance config .*open-ship\.yml:/);
		for (const issue of [
			"colour: unknown key",
			"model_roles.lens: is required",
			"model_roles.verifier.credential: names no credential",
			"repos[0]: must look like owner/name",
		]) {
			expect((error as Error).message).toContain(issue);
		}
	});

	it("boots with a Model role on a built-in pi-ai provider", async () => {
		instance = await TestInstance.start({
			runtime,
			config: (c) => (c.model_roles.lens = { provider: "anthropic", model: "claude-haiku-4-5", credential: "scripted", thinking: "low" }),
		});
		expect(instance.url).toMatch(/^http:/);
	});
});

// The Model roles are checked against the pi-ai providers as each runtime starts its models.
describe.each(RUNTIMES)("Instance config at boot: Model roles and check-config (%s runtime)", (runtime) => {
	let instance: TestInstance | undefined;
	let modelServer: OpenAICompatibleServer | undefined;
	afterEach(async () => {
		await instance?.close();
		await modelServer?.close();
		instance = undefined;
		modelServer = undefined;
	});

	it("check-config refuses the local Sandbox backend without the opt-in", async () => {
		instance = await TestInstance.start({ runtime, boot: false, config: (c) => (c.sandbox = { backend: "local", allow_unsafe_local: false }) });

		await expect(instance.checkConfig()).rejects.toThrow("set sandbox.allow_unsafe_local: true to use it");
	});

	it("stops boot when a Model role names a provider that pi-ai does not know", async () => {
		await expect(
			TestInstance.start({ runtime, config: (c) => (c.model_roles.lens.provider = "no-such-provider") }),
		).rejects.toThrow("model_roles.lens.provider: unknown provider no-such-provider");
	});

	it("stops boot when a Model role names a model that its provider does not have", async () => {
		await expect(
			TestInstance.start({
				runtime,
				config: (c) => (c.model_roles.lens = { provider: "anthropic", model: "no-such-model", credential: "scripted" }),
			}),
		).rejects.toThrow("model_roles.lens.model: provider anthropic has no model no-such-model");
	});

	it("runs the lens role on an OpenAI-compatible server named by base URL, with the API key from its variable", async () => {
		modelServer = new OpenAICompatibleServer();
		const baseUrl = await modelServer.start();
		instance = await TestInstance.start({
			runtime,
			config: (c) => {
				c.credentials.local = { type: "api_key", env: "LOCAL_MODEL_KEY" };
				c.providers = { local: { base_url: baseUrl, api: "openai-completions" } };
				c.model_roles.lens = { provider: "local", model: "llama3.1:8b", credential: "local" };
				c.review = { level: "quick" };
			},
			env: { LOCAL_MODEL_KEY: "local-secret" },
		});
		modelServer.replyWithToolCall("submit_findings", {
			findings: [{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1." }],
		});
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 21 });

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(modelServer.requests).toHaveLength(1);
		expect(modelServer.requests[0]).toMatchObject({
			path: "/v1/chat/completions",
			authorization: "Bearer local-secret",
			body: { model: "llama3.1:8b" },
		});
		expect(instance.forge.reviews("acme/app", 21)[0]!.comments).toEqual([
			{ path: "src/sum.ts", line: 2, body: expect.stringContaining("The total starts at 1.") },
		]);
	});
});

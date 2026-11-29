import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { OpenAICompatibleServer } from "./harness/openai-compatible-server.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";

describe("Restart during a Review", () => {
	let instance: TestInstance | undefined;
	let modelServer: OpenAICompatibleServer | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await modelServer?.close();
		modelServer = undefined;
	});

	it("finishes a Review cut off while the Lens works, with one Check and one review", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 11 });
		const lens = instance.lens.hold();
		await instance.sendPullRequest("opened", pr);
		await lens.reached;

		await instance.stop();
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await instance.boot();
		await instance.reviewCompleted(pr);

		expect(instance.forge.checks("acme/app")).toMatchObject([
			{ name: "Open Ship Review", headSha: pr.headSha, status: "completed", conclusion: "neutral" },
		]);
		const reviews = instance.forge.reviews("acme/app", 11);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	});

	it("does not post the review twice when the Instance stops right after posting it", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 12 });
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		const posting = instance.forge.holdNext("postReview");
		await instance.sendPullRequest("opened", pr);
		await posting.reached;

		const stopped = instance.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		posting.release();
		await stopped;
		await instance.boot();
		await instance.reviewCompleted(pr);

		expect(instance.forge.checks("acme/app")).toMatchObject([{ status: "completed", conclusion: "neutral" }]);
		expect(instance.forge.reviews("acme/app", 12)).toHaveLength(1);
	});

	it("does not create a second Check when the Instance stops right after creating it", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 13 });
		instance.lens.replyWithFindings([]);
		const creating = instance.forge.holdNext("createCheck");
		await instance.sendPullRequest("opened", pr);
		await creating.reached;

		const stopped = instance.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		creating.release();
		await stopped;
		await instance.boot();
		await instance.reviewCompleted(pr);

		expect(instance.forge.checks("acme/app")).toHaveLength(1);
		expect(instance.forge.reviews("acme/app", 13)).toHaveLength(1);
	});
	it("finishes a Review on the models of the new Instance config when a restart removes the provider of the Lens", async () => {
		// Provider A: an OpenAI-compatible router, as Open Ship inference is on a Hosted Instance.
		modelServer = new OpenAICompatibleServer();
		const baseUrl = await modelServer.start();
		const onRouter = (c: ConfigObject) => {
			c.credentials.router = { type: "api_key", env: "ROUTER_KEY" };
			c.providers = { router: { base_url: baseUrl, api: "openai-completions" } };
			c.model_roles.lens = { provider: "router", model: "anthropic/claude-sonnet-5.5", credential: "router" };
		};
		instance = await TestInstance.start({ config: onRouter, env: { ROUTER_KEY: "router-secret" } });
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 14 });
		const call = modelServer.hold();
		await instance.sendPullRequest("opened", pr);
		await call.reached;

		// A save of another Payment path writes a new Instance config and restarts the Instance: provider A is gone, and
		// the lens role names provider B.
		await instance.stop();
		await writeFile(instance.configPath, stringify(TestInstance.defaultConfig()));
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await instance.boot();
		await instance.reviewCompleted(pr);

		expect(modelServer.requests).toHaveLength(1);
		expect(instance.lens.calls).toBe(1);
		expect(instance.forge.checks("acme/app")).toMatchObject([{ status: "completed", conclusion: "neutral" }]);
		expect(instance.forge.reviews("acme/app", 14)[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	});
});

// The Docker option of the Instance stack, as an Operator deploys it with `bun alchemy`. On a machine with no Docker,
// docker is the fake CLI of test/stack/fake-docker.ts: it runs the Rivet engine, the nodes of the pool and the HTTP
// server as processes on this machine, from the images that the deploy builds. test/stack/smoke.sh runs the same deploy
// on a real Docker.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeForge } from "./harness/fake-forge.ts";
import { pullRequestPayload, signPayload } from "./harness/webhooks.ts";
import { NODE_IMAGE_CONTEXT } from "../src/stack/docker-pool.ts";
import { StackCli } from "./stack/stack-cli.ts";

const WEBHOOK_SECRET = "stack-test-webhook-secret";
const SECRETS = { ANTHROPIC_API_KEY: "sk-stack-test-model-key", GITHUB_APP_PRIVATE_KEY: "stack-test-app-key", GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET };
const DEPLOY_MS = 240_000;

describe("The Instance stack on Docker, on the protected stage prod", () => {
	let stack: StackCli;
	let deployed: { code: number | null; output: string };
	beforeAll(async () => {
		stack = await StackCli.docker({ stage: "prod", env: SECRETS });
		deployed = await stack.deploy();
	}, DEPLOY_MS);
	afterAll(() => stack?.dispose(), DEPLOY_MS);

	it("deploys, then answers the health check through a node of the pool", async () => {
		expect(deployed.code, deployed.output).toBe(0);
		const response = await waitForHealth(stack.url);
		expect(response).toEqual({ status: 200, body: '{"status":"ok"}' });
	});

	it("accepts a webhook signed with the webhook secret from the deploy environment, and refuses an unsigned one", async () => {
		const forge = new FakeForge();
		const body = JSON.stringify(pullRequestPayload("opened", forge.addPullRequest({ repo: "acme/app", number: 1 })));
		const post = (signature: string) =>
			fetch(new URL("/webhooks/github", stack.url), {
				method: "POST",
				headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": signature },
				body,
			});
		expect((await post(await signPayload(WEBHOOK_SECRET, body))).status).toBe(202);
		expect((await post("sha256=00")).status).toBe(401);
		await forge.dispose();
	});

	// test/instance-stack-docker-sandbox.test.ts runs a Steward round with the docker Sandbox backend on a real Docker.
	it("runs the nodes from the node image with git and the docker CLI, with the socket of the Docker daemon mounted", async () => {
		const docker = JSON.parse(await readFile(join(stack.folder, "docker", "state.json"), "utf8"));
		const nodes = docker.services.find((s: { Spec: { Name: string } }) => s.Spec.Name.includes("nodesnodes"));
		expect(nodes.Spec.TaskTemplate.ContainerSpec.Mounts).toContainEqual({ Type: "bind", Source: "/var/run/docker.sock", Target: "/var/run/docker.sock" });
		const built = docker.images.map((image: { context: string }) => image.context);
		expect(built).toContain(NODE_IMAGE_CONTEXT);
		const dockerfile = await readFile(join(NODE_IMAGE_CONTEXT, "Dockerfile"), "utf8");
		expect(dockerfile).toMatch(/apt-get install .*\bgit\b/);
		expect(dockerfile).toContain("download.docker.com/linux/static/stable");
		expect(dockerfile).toContain("bun add rivetkit@${RIVETKIT_VERSION}");
		// The bundle of the Instance program has no pi-env folder next to it: a Sandbox backend copies the daemon from here.
		expect(dockerfile).toContain("bun add @earendil-works/pi-env@${PI_ENV_VERSION}");
		expect(dockerfile).toContain("ENV OPEN_SHIP_PI_ENV_PACKAGE=/app/node_modules/@earendil-works/pi-env");
		const calls = await readFile(join(stack.folder, "docker", "calls.log"), "utf8");
		const pkg = JSON.parse(await readFile(join(import.meta.dirname, "..", "package.json"), "utf8"));
		expect(calls).toContain(`PI_ENV_VERSION=${pkg.dependencies["@earendil-works/pi-env"]}`);
	});

	it("keeps no secret value in the stack state in plain text", async () => {
		const state = await readTree(join(stack.folder, ".alchemy", "state"));
		expect(state.length).toBeGreaterThan(0);
		for (const value of Object.values(SECRETS)) expect(state).not.toContain(value);
		// The admin token of the control plane is a secret too: the engine got it, and the state holds it sealed.
		const calls = await readFile(join(stack.folder, "docker", "calls.log"), "utf8");
		const token = /RIVET__AUTH__ADMIN_TOKEN=([^"]+)/.exec(calls)?.[1];
		expect(token).toBeDefined();
		expect(state).not.toContain(token);
	});

	it("shows the change of a deploy in `bun alchemy plan`, and changes nothing", async () => {
		const plan = await stack.plan({ OPEN_SHIP_NODES: "2" });
		expect(plan.code, plan.output).toBe(0);
		expect(plan.output).toMatch(/\[NodesNodes\] update/);
		expect(plan.output).not.toMatch(/\[Rivet\w*\] (update|replace|delete)/);
		const docker = JSON.parse(await readFile(join(stack.folder, "docker", "state.json"), "utf8"));
		const nodes = docker.services.find((s: { Spec: { Name: string } }) => s.Spec.Name.includes("nodesnodes"));
		expect(nodes.Spec.Mode.Replicated.Replicas).toBe(1);
	}, DEPLOY_MS);

	it("refuses to destroy the control plane of a protected stage, and the Instance still answers", async () => {
		const destroyed = await stack.destroy();
		expect(destroyed.code).not.toBe(0);
		expect(destroyed.output).toMatch(/ProtectedResource|protect/i);
		expect(destroyed.output).toMatch(/RivetEngine|RivetData/);
		expect((await waitForHealth(stack.url)).status).toBe(200);
	}, DEPLOY_MS);

	it("destroys every resource once the stage is no longer protected", async () => {
		const unprotect = { OPEN_SHIP_PROTECTED_STAGES: "none" };
		expect((await stack.deploy(unprotect)).code).toBe(0);
		const destroyed = await stack.destroy(unprotect);
		expect(destroyed.code, destroyed.output).toBe(0);
		const docker = JSON.parse(await readFile(join(stack.folder, "docker", "state.json"), "utf8"));
		expect({ services: docker.services, volumes: docker.volumes, networks: docker.networks }).toEqual({ services: [], volumes: [], networks: [] });
		await expect(fetch(new URL("/healthz", stack.url))).rejects.toThrow();
	}, DEPLOY_MS);
});

/** GET /healthz until it answers 200, for at most 60 seconds: the nodes connect a few seconds after the deploy ends. */
async function waitForHealth(url: string): Promise<{ status: number; body: string }> {
	const deadline = Date.now() + 60_000;
	let last = { status: 0, body: "" };
	while (Date.now() < deadline) {
		try {
			const response = await fetch(new URL("/healthz", url), { signal: AbortSignal.timeout(10_000) });
			last = { status: response.status, body: await response.text() };
			if (last.status === 200) return last;
		} catch {}
		await new Promise((done) => setTimeout(done, 500));
	}
	return last;
}

/** Every file under `folder`, as one string. */
async function readTree(folder: string): Promise<string> {
	const files = await readdir(folder, { recursive: true, withFileTypes: true });
	const texts = await Promise.all(files.filter((f) => f.isFile()).map((f) => readFile(join(f.parentPath, f.name), "utf8")));
	return texts.join("\n");
}

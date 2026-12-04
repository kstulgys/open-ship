// A Steward round with the docker Sandbox backend on an Instance stack on a real Docker: the node of the pool runs the
// docker CLI of its image against the Docker daemon of the host, through the socket that the stack mounts into it, and
// pushes the fix with host git. The test needs a Docker daemon, so it is skipped where none runs (the fake docker CLI
// starts no containers). test/instance-stack-docker.test.ts checks the node image and the socket mount with the fake.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { FakeGitHubRestApi } from "./harness/fake-github-rest-api.ts";
import { OpenAICompatibleServer } from "./harness/openai-compatible-server.ts";
import { SandboxContainers } from "./harness/sandbox-containers.ts";
import { issueCommentPayload, signPayload } from "./harness/webhooks.ts";
import { HostRelay } from "./stack/host-relay.ts";
import { StackCli } from "./stack/stack-cli.ts";

const DOCKER_RUNS = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const SANDBOX_IMAGE = process.env.OPEN_SHIP_TEST_DOCKER_IMAGE ?? "node:22-bookworm";
const WEBHOOK_SECRET = "stack-sandbox-webhook-secret";
const BASE_SUM = "export function sum(values: number[]): number {\n\tlet total = 0;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const BROKEN_SUM = BASE_SUM.replace("let total = 0;", "let total = 1;");
const DEPLOY_MS = 300_000;

function gatewayAddress(): string {
	const gateway = spawnSync("docker", ["network", "inspect", "docker_gwbridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" });
	if (gateway.status !== 0 || gateway.stdout.trim() === "") throw new Error(`No docker_gwbridge network: ${gateway.stderr}`);
	return gateway.stdout.trim();
}

if (!DOCKER_RUNS) console.warn("Docker is not available, so the Steward round with the docker Sandbox backend on an Instance stack is skipped.");

describe.skipIf(!DOCKER_RUNS)("A Steward round with the docker Sandbox backend on an Instance stack on Docker", () => {
	let folder: string;
	let stack: StackCli;
	let forge: FakeForge;
	let plane: FakeControlPlane;
	let api: FakeGitHubRestApi;
	let models: OpenAICompatibleServer;
	let relay: HostRelay | undefined;
	let containers: SandboxContainers | undefined;

	beforeAll(async () => {
		containers = SandboxContainers.watch();
		folder = await mkdtemp(join(tmpdir(), "open-ship-stack-sandbox-"));
		const direct = process.env.OPEN_SHIP_TEST_HOST_ADDRESS;
		const listen = direct ? "0.0.0.0" : "127.0.0.1";
		forge = new FakeForge();
		plane = await FakeControlPlane.start(listen);
		api = new FakeGitHubRestApi(forge, (authorization) => plane.accepts(authorization));
		await api.start(listen);
		models = new OpenAICompatibleServer();
		const modelUrl = await models.start(listen);
		const configPath = join(folder, "open-ship.yml");
		stack = await StackCli.docker({
			stage: "sandbox",
			docker: "real",
			env: { OPEN_SHIP_CONFIG: configPath, OPEN_SHIP_BROKER_TOKEN: plane.instanceToken, GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET, LOCAL_MODEL_KEY: "stack-sandbox-model-key" },
		});
		if (!direct) relay = await HostRelay.start([api.url, plane.url, modelUrl], gatewayAddress());
		const reach = (url: string) => (relay ? relay.url(url) : url.replace("127.0.0.1", direct!));
		await writeFile(
			configPath,
			stringify({
				data_dir: "/data/instance",
				github: { base_url: reach(api.url), token_broker: { url: reach(plane.url), token_env: "OPEN_SHIP_BROKER_TOKEN" }, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" },
				credentials: { local: { type: "api_key", env: "LOCAL_MODEL_KEY" } },
				providers: { local: { base_url: reach(modelUrl), api: "openai-completions" } },
				model_roles: {
					lens: { provider: "local", model: "scripted", credential: "local" },
					verifier: { provider: "local", model: "scripted", credential: "local" },
					steward: { provider: "local", model: "scripted", credential: "local" },
				},
				repos: ["acme/app"],
				sandbox: { backend: "docker", image: SANDBOX_IMAGE },
			}),
		);
		const deployed = await stack.deploy();
		if (deployed.code !== 0) throw new Error(`The deploy failed:\n${deployed.output.slice(-6000)}`);
		await until(async () => (await fetch(new URL("/healthz", stack.url), { signal: AbortSignal.timeout(10_000) })).ok, 90_000, "the health check");
	}, DEPLOY_MS);

	afterAll(async () => {
		await stack?.dispose();
		containers?.removeLeft();
		await relay?.stop();
		await models?.close();
		await api?.stop();
		await plane?.stop();
		await forge?.dispose();
		if (folder) await rm(folder, { recursive: true, force: true });
	}, DEPLOY_MS);

	it("fixes a failing check in a Sandbox container on the Docker host, and pushes the fix", async () => {
		// The Steward is off in a Repo with no `steward.mode`, and `@open-ship steward` then starts no session.
		forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "manual" } });
		const pr = await forge.addGitPullRequest({ repo: "acme/app", number: 1 }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
		forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "FAIL test/sum.test.ts > sum of no values\nexpected 1 to be 0" });
		// The bash call leaves its proof of the container in the commit.
		models.replyWithToolCall("bash", { command: "test -f /.dockerenv && pwd > where.txt" });
		models.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		models.replyWithToolCall("push", { message: "Start the sum at 0" });
		models.replyWithToolCall("finish_steward", { summary: "Fixed in Docker." });

		const body = JSON.stringify(issueCommentPayload(pr, "@open-ship steward", { login: "alice", type: "User" }, 501));
		const response = await fetch(new URL("/webhooks/github", stack.url), {
			method: "POST",
			headers: { "content-type": "application/json", "x-github-event": "issue_comment", "x-github-delivery": "stack-sandbox-1", "x-hub-signature-256": await signPayload(WEBHOOK_SECRET, body) },
			body,
		});
		expect(response.status).toBe(202);

		// A session that does not start or that stops says why in a comment, so a timeout shows the comments.
		const comments = () => forge.comments("acme/app", pr.number).map((c) => c.body).join("\n---\n");
		await until(async () => (await forge.commitsSince("acme/app", pr.headRef, pr.headSha)).length > 0, 240_000, "the push of the Steward", comments);
		const [commit] = await forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commit).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
		expect(await forge.fileAt("acme/app", commit!.sha, "where.txt")).toBe("/workspace");
		expect(await forge.fileAt("acme/app", commit!.sha, "src/sum.ts")).toContain("let total = 0;");
		// The round removes its Sandbox container from the Docker host after the push.
		expect(await containers!.gone(60_000)).toEqual([]);
	}, DEPLOY_MS);
});

async function until(check: () => Promise<boolean> | boolean, ms: number, what: string, detail?: () => string): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await Promise.resolve().then(check).catch(() => false)) return;
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error(`Timed out: ${what}.${detail ? `\n${detail()}` : ""}`);
}

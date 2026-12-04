// The Instance stack runs Reviews on the nodes of its pool, and a redeploy that rolls the nodes of a 2-node pool loses
// no Run. The stack deploys as an Operator deploys it, with `bun alchemy`. The fake Forge, its GitHub API, the token broker
// and the model server run in the test process.
//
// With no Docker daemon, docker is the fake CLI of test/stack/fake-docker.ts, which runs the engine, the nodes and the
// server as processes on this machine. Where a Docker daemon runs, the test deploys to it, and StackCli puts the engine in
// swarm mode for the time of the test. The containers then reach the servers of the test process through the relay of
// test/stack/host-relay.ts, at the gateway of the docker_gwbridge network: a host firewall can drop every connection from
// a container to the host. With OPEN_SHIP_TEST_HOST_ADDRESS set, they reach the servers at that address directly.
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { FakeGitHubRestApi } from "./harness/fake-github-rest-api.ts";
import { OpenAICompatibleServer } from "./harness/openai-compatible-server.ts";
import { pullRequestPayload, signPayload } from "./harness/webhooks.ts";
import { HostRelay } from "./stack/host-relay.ts";
import { StackCli } from "./stack/stack-cli.ts";

const DOCKER = spawnSync("docker", ["info"]).status === 0 ? "real" : "fake";
const WEBHOOK_SECRET = "stack-review-webhook-secret";
const REPO = "acme/app";
/** The repo of the Review that the redeploy cuts off. */
const REPO_2 = "acme/lib";
const BASE_SUM = "export function sum(values: number[]): number {\n\tlet total = 0;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const BROKEN_SUM = BASE_SUM.replace("let total = 0;", "let total = 1;");
const DEPLOY_MS = 240_000;

/** The gateway of the docker_gwbridge network, which `docker swarm init` makes: an address of this machine for the containers. */
function gatewayAddress(): string {
	const gateway = spawnSync("docker", ["network", "inspect", "docker_gwbridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" });
	if (gateway.status !== 0 || gateway.stdout.trim() === "") throw new Error(`No docker_gwbridge network: ${gateway.stderr}`);
	return gateway.stdout.trim();
}

describe(`The Instance stack on Docker (${DOCKER}), with a pool of 2 nodes`, () => {
	let folder: string;
	let configPath: string;
	let config: Record<string, unknown>;
	let stack: StackCli;
	let forge: FakeForge;
	let plane: FakeControlPlane;
	let api: FakeGitHubRestApi;
	let models: OpenAICompatibleServer;
	let relay: HostRelay | undefined;

	beforeAll(async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-stack-review-"));
		const direct = DOCKER === "real" ? process.env.OPEN_SHIP_TEST_HOST_ADDRESS : undefined;
		const listen = direct ? "0.0.0.0" : "127.0.0.1";
		forge = new FakeForge();
		plane = await FakeControlPlane.start(listen);
		api = new FakeGitHubRestApi(forge, (authorization) => plane.accepts(authorization));
		await api.start(listen);
		models = new OpenAICompatibleServer();
		const modelUrl = await models.start(listen);
		configPath = join(folder, "open-ship.yml");
		stack = await StackCli.docker({
			stage: "review",
			docker: DOCKER,
			env: {
				OPEN_SHIP_CONFIG: configPath,
				OPEN_SHIP_NODES: "2",
				OPEN_SHIP_BROKER_TOKEN: plane.instanceToken,
				GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
				LOCAL_MODEL_KEY: "stack-review-model-key",
			},
		});
		if (DOCKER === "real" && !direct) relay = await HostRelay.start([api.url, plane.url, modelUrl], gatewayAddress());
		const reach = (url: string) => (relay ? relay.url(url) : direct ? url.replace("127.0.0.1", direct) : url);
		config = {
			data_dir: DOCKER === "real" ? "/data/instance" : join(folder, "data"),
			github: { base_url: reach(api.url), token_broker: { url: reach(plane.url), token_env: "OPEN_SHIP_BROKER_TOKEN" }, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" },
			credentials: { local: { type: "api_key", env: "LOCAL_MODEL_KEY" } },
			providers: { local: { base_url: reach(modelUrl), api: "openai-completions" } },
			model_roles: {
				lens: { provider: "local", model: "scripted", credential: "local" },
				verifier: { provider: "local", model: "scripted", credential: "local" },
			},
			repos: [REPO, REPO_2],
			sandbox: { backend: "local", allow_unsafe_local: true },
			review: { level: "quick" },
		};
		await writeFile(configPath, stringify(config));
		const deployed = await stack.deploy();
		if (deployed.code !== 0) throw new Error(`The deploy failed:\n${deployed.output.slice(-6000)}`);
		await until(async () => (await fetch(new URL("/healthz", stack.url), { signal: AbortSignal.timeout(10_000) })).ok, 90_000, "the health check");
	}, DEPLOY_MS);

	afterAll(async () => {
		await stack?.dispose();
		await relay?.stop();
		await models?.close();
		await api?.stop();
		await plane?.stop();
		await forge?.dispose();
		if (folder) await rm(folder, { recursive: true, force: true });
	}, DEPLOY_MS);

	/** Send a signed `pull_request` webhook for `pr` to the server of the stack; resolve its HTTP status. */
	/** What the server and the nodes printed, with the fake docker CLI, for the message of a failed wait. */
	async function printed(): Promise<string> {
		const logs = join(stack.folder, "docker");
		const files = (await readdir(logs).catch(() => [] as string[])).filter((file) => file.endsWith(".log") && !file.includes("rivetengine") && file !== "calls.log");
		const texts = await Promise.all(files.map(async (file) => `--- ${file}\n${(await readFile(join(logs, file), "utf8")).slice(-3000)}`));
		return [`model requests: ${models.requests.length}`, `checks: ${JSON.stringify([...forge.checks(REPO), ...forge.checks(REPO_2)].map((c) => [c.name, c.status, c.output?.title]))}`, ...texts].join("\n");
	}

	async function opened(pr: ReturnType<FakeForge["addPullRequest"]>, delivery: string): Promise<number> {
		const body = JSON.stringify(pullRequestPayload("opened", pr));
		const response = await fetch(new URL("/webhooks/github", stack.url), {
			method: "POST",
			headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": delivery, "x-hub-signature-256": await signPayload(WEBHOOK_SECRET, body) },
			body,
		});
		return response.status;
	}

	it("runs a Review on the nodes of the pool, and posts its Finding once", async () => {
		forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const pr = await forge.addGitPullRequest({ repo: REPO, number: 1 }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
		models.replyWithToolCall("submit_findings", { findings: [{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1, so sum([]) is 1." }] });
		models.replyWithToolCall("submit_verdict", { verdict: "confirmed", severity: "important", reason: "sum([]) returns 1." });

		expect(await opened(pr, "stack-delivery-1")).toBe(202);

		await until(() => forge.reviews(REPO, 1).length > 0, 120_000, "the review on the pull request", printed);
		expect(forge.reviews(REPO, 1)).toHaveLength(1);
		expect(forge.reviews(REPO, 1)[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	}, DEPLOY_MS);

	it("loses no Run when a redeploy rolls both nodes of the pool during a Review", async () => {
		forge.setRepoConfig(REPO_2, { review: { trigger: "once" } });
		const pr = await forge.addGitPullRequest({ repo: REPO_2, number: 2 }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
		models.replyWithToolCall("submit_findings", { findings: [{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1, so sum([]) is 1." }] });
		// The Lens answers; the verifier waits for an answer that never comes, while the redeploy replaces both nodes.
		const verifying = models.hold(1);
		let reached = false;
		void verifying.reached.then(() => (reached = true));
		expect(await opened(pr, "stack-delivery-2")).toBe(202);
		await until(() => reached, 180_000, "the model call of the verifier", printed);

		// A change to the Instance config changes the environment of the nodes, so the deploy replaces them.
		await writeFile(configPath, `# redeployed\n${stringify(config)}`);
		models.replyWithToolCall("submit_verdict", { verdict: "confirmed", severity: "important", reason: "sum([]) returns 1." });
		const redeployed = await stack.deploy();
		expect(redeployed.code, redeployed.output.slice(-4000)).toBe(0);
		expect(redeployed.output).toMatch(/\[NodesNodes\] update/);

		await until(() => forge.reviews(REPO_2, 2).length > 0, 240_000, "the review on the pull request after the redeploy", printed);
		expect(forge.reviews(REPO_2, 2)).toHaveLength(1);
		expect(forge.reviews(REPO_2, 2)[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
		// One Lens call for each pull request: the Review of the second one continued, and did not start again.
		expect(models.requests.filter((r) => JSON.stringify(r.body.messages).includes("Lens: general"))).toHaveLength(2);
	}, 480_000);
});

async function until(check: () => Promise<boolean> | boolean, ms: number, what: string, detail?: () => Promise<string>): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await Promise.resolve().then(check).catch(() => false)) return;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error(`Timed out: ${what}.${detail ? `\n${await detail()}` : ""}`);
}

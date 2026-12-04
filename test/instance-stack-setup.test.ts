// The setup page on an Instance stack: the stack deploys with no GitHub App, the Operator creates the app on the setup
// page of the server, and the Instance runs with it on every node, with no restart and no new deploy. The setup page
// keeps the app sealed in the Instance aggregate, where each node reads it. The stack deploys as an Operator deploys it,
// with `bun alchemy`; the fake Forge, its GitHub API (which serves the new app and its installation tokens) and the
// model server run in the test process.
//
// With no Docker daemon, docker is the fake CLI of test/stack/fake-docker.ts. Where a Docker daemon runs, the test
// deploys to it, as test/instance-stack-review.test.ts does.
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { FakeForge } from "./harness/fake-forge.ts";
import { type FakeApp, FakeGitHubRestApi } from "./harness/fake-github-rest-api.ts";
import { readSetupPage } from "./harness/fake-github-api.ts";
import { OpenAICompatibleServer } from "./harness/openai-compatible-server.ts";
import { pullRequestPayload, signPayload } from "./harness/webhooks.ts";
import { HostRelay } from "./stack/host-relay.ts";
import { StackCli } from "./stack/stack-cli.ts";

const DOCKER = spawnSync("docker", ["info"]).status === 0 ? "real" : "fake";
const REPOS = ["acme/app", "acme/lib", "acme/web"];
const BASE_SUM = "export function sum(values: number[]): number {\n\tlet total = 0;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const BROKEN_SUM = BASE_SUM.replace("let total = 0;", "let total = 1;");
const DEPLOY_MS = 240_000;

function gatewayAddress(): string {
	const gateway = spawnSync("docker", ["network", "inspect", "docker_gwbridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"], { encoding: "utf8" });
	if (gateway.status !== 0 || gateway.stdout.trim() === "") throw new Error(`No docker_gwbridge network: ${gateway.stderr}`);
	return gateway.stdout.trim();
}

describe(`The setup page of an Instance stack on Docker (${DOCKER}), with a pool of 2 nodes`, () => {
	let folder: string;
	let stack: StackCli;
	let forge: FakeForge;
	let api: FakeGitHubRestApi;
	let app: FakeApp;
	let models: OpenAICompatibleServer;
	let relay: HostRelay | undefined;
	let configPath: string;
	let config: Record<string, unknown>;

	beforeAll(async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-stack-setup-"));
		const direct = DOCKER === "real" ? process.env.OPEN_SHIP_TEST_HOST_ADDRESS : undefined;
		const listen = direct ? "0.0.0.0" : "127.0.0.1";
		forge = new FakeForge();
		// No call passes before the app exists: each call must carry the installation token of the new app.
		api = new FakeGitHubRestApi(forge, () => false);
		app = api.serveApp();
		await api.start(listen);
		models = new OpenAICompatibleServer();
		const modelUrl = await models.start(listen);
		configPath = join(folder, "open-ship.yml");
		stack = await StackCli.docker({
			stage: "setup",
			docker: DOCKER,
			env: { OPEN_SHIP_CONFIG: configPath, OPEN_SHIP_NODES: "2", OPEN_SHIP_SIGN_IN_KEY: "stack-setup-sign-in-key", LOCAL_MODEL_KEY: "stack-setup-model-key" },
		});
		if (DOCKER === "real" && !direct) relay = await HostRelay.start([api.url, modelUrl], gatewayAddress());
		const reach = (url: string) => (relay ? relay.url(url) : direct ? url.replace("127.0.0.1", direct) : url);
		// No GitHub App: the Instance starts in the setup state.
		config = {
			data_dir: DOCKER === "real" ? "/data/instance" : join(folder, "data"),
			github: { base_url: reach(api.url) },
			credentials: { local: { type: "api_key", env: "LOCAL_MODEL_KEY" } },
			providers: { local: { base_url: reach(modelUrl), api: "openai-completions" } },
			model_roles: {
				lens: { provider: "local", model: "scripted", credential: "local" },
				verifier: { provider: "local", model: "scripted", credential: "local" },
			},
			repos: REPOS,
			sandbox: { backend: "local", allow_unsafe_local: true },
			review: { level: "quick" },
		};
		await writeFile(configPath, stringify(config));
		const deployed = await stack.deploy();
		if (deployed.code !== 0) throw new Error(`The deploy failed:\n${deployed.output.slice(-6000)}`);
		await until(async () => (await health()).status === "setup", 90_000, "the health check in the setup state", printed);
	}, DEPLOY_MS);

	afterAll(async () => {
		await stack?.dispose();
		await relay?.stop();
		await models?.close();
		await api?.stop();
		await forge?.dispose();
		if (folder) await rm(folder, { recursive: true, force: true });
	}, DEPLOY_MS);

	async function health(): Promise<{ status?: string }> {
		const response = await fetch(new URL("/healthz", stack.url), { signal: AbortSignal.timeout(10_000) });
		return (await response.json()) as { status?: string };
	}

	/** What the server printed: the setup URL is in it. */
	async function serverLog(): Promise<string> {
		if (DOCKER === "real") {
			const names = spawnSync("docker", ["service", "ls", "--format", "{{.Name}}"], { encoding: "utf8" }).stdout.split("\n");
			const server = names.find((name) => /instanceserver/i.test(name));
			return server ? spawnSync("docker", ["service", "logs", "--raw", server], { encoding: "utf8" }).stdout : "";
		}
		const logs = join(stack.folder, "docker");
		const files = (await readdir(logs)).filter((file) => /instanceserver/i.test(file) && file.endsWith(".log"));
		return (await Promise.all(files.map((file) => readFile(join(logs, file), "utf8")))).join("\n");
	}

	async function printed(): Promise<string> {
		const logs = join(stack.folder, "docker");
		const files = (await readdir(logs).catch(() => [] as string[])).filter((file) => file.endsWith(".log") && !file.includes("rivetengine") && file !== "calls.log");
		const texts = await Promise.all(files.map(async (file) => `--- ${file}\n${(await readFile(join(logs, file), "utf8")).slice(-3000)}`));
		return [`refused: ${JSON.stringify(api.refused)}`, `unknown: ${JSON.stringify(api.unknown)}`, ...texts].join("\n");
	}

	async function opened(pr: ReturnType<FakeForge["addPullRequest"]>, delivery: string): Promise<number> {
		const body = JSON.stringify(pullRequestPayload("opened", pr));
		const response = await fetch(new URL("/webhooks/github", stack.url), {
			method: "POST",
			headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": delivery, "x-hub-signature-256": await signPayload(app.webhook_secret, body) },
			body,
		});
		return response.status;
	}

	it("creates the GitHub App on the setup page, then runs Reviews with it on the nodes, with no restart", async () => {
		const token = /\/setup\?token=(\w+)/.exec(await serverLog())?.[1];
		expect(token, await printed()).toBeDefined();
		const { action } = await readSetupPage(new URL(`/setup?token=${token}`, stack.url).href);
		const callback = await fetch(new URL(`/setup/callback?code=c0de&state=${new URL(action).searchParams.get("state")}`, stack.url));

		expect(callback.status, await callback.clone().text()).toBe(200);
		expect(await callback.text()).toContain("no restart");
		expect(api.conversions).toEqual(["c0de"]);
		await until(async () => (await health()).status === "ok", 60_000, "the health check after setup", printed);
		expect((await fetch(new URL("/setup", stack.url))).status).toBe(404);

		// A Review on each of three Repos: the control plane spreads the Runs over both nodes, and each one needs the app.
		for (const [index, repo] of REPOS.entries()) {
			forge.setRepoConfig(repo, { review: { trigger: "once" } });
			const pr = await forge.addGitPullRequest({ repo, number: index + 1 }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
			models.replyWithToolCall("submit_findings", { findings: [{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1, so sum([]) is 1." }] });
			models.replyWithToolCall("submit_verdict", { verdict: "confirmed", severity: "important", reason: "sum([]) returns 1." });
			expect(await opened(pr, `stack-setup-${index}`)).toBe(202);
			await until(() => forge.reviews(repo, index + 1).length > 0, 120_000, `the review on ${repo}`, printed);
			expect(forge.reviews(repo, index + 1)[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
		}
		expect(api.refused).toEqual([]);
	}, DEPLOY_MS);

	it("keeps no key of the app in the stack state, and the app stays after a redeploy that replaces the nodes", async () => {
		const state = await readTree(join(stack.folder, ".alchemy", "state"));
		for (const secret of [app.pem.split("\n")[1]!, app.webhook_secret, app.client_secret]) expect(state).not.toContain(secret);

		// A change to the Instance config changes the environment of the nodes and the server, so the deploy replaces them.
		await writeFile(configPath, `# redeployed\n${stringify(config)}`);
		const redeployed = await stack.deploy();

		expect(redeployed.code, redeployed.output.slice(-4000)).toBe(0);
		expect(redeployed.output).toMatch(/\[NodesNodes\] update/);
		await until(async () => (await health()).status === "ok", 90_000, "the health check after the redeploy", printed);
		expect((await serverLog()).match(/\/setup\?token=/g)).toHaveLength(1);
		expect((await fetch(new URL("/setup", stack.url))).status).toBe(404);
	}, DEPLOY_MS);
});

async function readTree(folder: string): Promise<string> {
	const files = await readdir(folder, { recursive: true, withFileTypes: true });
	const texts = await Promise.all(files.filter((f) => f.isFile()).map((f) => readFile(join(f.parentPath, f.name), "utf8")));
	return texts.join("\n");
}

async function until(check: () => Promise<boolean> | boolean, ms: number, what: string, detail?: () => Promise<string>): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await Promise.resolve().then(check).catch(() => false)) return;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error(`Timed out: ${what}.${detail ? `\n${await detail()}` : ""}`);
}

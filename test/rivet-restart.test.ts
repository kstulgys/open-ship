// A Review Run that a restart cuts off continues on the local Rivet host, and an Approvals evaluation that sleeps
// across a restart wakes at its time. The test starts the Rivet engine (the
// rivet-engine binary of @rivetkit/engine-cli, with its data in a temporary folder), a node of its pool and the HTTP
// server of the Instance program, each in a process of its own. The fake Forge, its GitHub API and the model server run
// in the test process. The node is killed while the verifier waits for its model, and a new node takes over.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getEnginePath } from "@rivetkit/engine-cli";
import { afterAll, beforeAll, expect, it } from "vitest";
import { stringify } from "yaml";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { FakeGitHubRestApi } from "./harness/fake-github-rest-api.ts";
import { OpenAICompatibleServer } from "./harness/openai-compatible-server.ts";
import { pullRequestPayload, pullRequestReviewPayload, signPayload } from "./harness/webhooks.ts";

const ENDPOINT = "http://127.0.0.1:6420";
const TOKEN = "rivet-test-token";
const SECRET = "test-webhook-secret";
const REPO = "acme/app";
const BASE_SUM = "export function sum(values: number[]): number {\n\tlet total = 0;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const BROKEN_SUM = BASE_SUM.replace("let total = 0;", "let total = 1;");

let folder: string;
let engine: ChildProcess | undefined;
let node: ChildProcess | undefined;
let server: ChildProcess | undefined;
let serverUrl: string;
let forge: FakeForge;
let plane: FakeControlPlane;
let api: FakeGitHubRestApi;
let models: OpenAICompatibleServer;
let env: Record<string, string | undefined>;
/** What the node and the server printed, for the message of a failed wait. */
let printed = "";

async function until(check: () => Promise<boolean> | boolean, ms: number, what: string): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await Promise.resolve().then(check).catch(() => false)) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`Timed out: ${what}. The node and the server printed:\n${printed.slice(-6000)}`);
}

const rivet = (path: string, init?: RequestInit) =>
	fetch(ENDPOINT + path, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });

/** Start a script of the harness in a process of its own; resolve when it prints `line`. */
function child(script: string, line: RegExp): Promise<{ process: ChildProcess; match: RegExpMatchArray }> {
	const started = spawn("bun", [script], { cwd: join(import.meta.dirname, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	return new Promise((resolve, reject) => {
		const read = (data: Buffer) => {
			output += String(data);
			printed += String(data);
			const match = line.exec(output);
			if (match) resolve({ process: started, match });
		};
		started.stdout!.on("data", read);
		started.stderr!.on("data", read);
		started.on("exit", (code) => reject(new Error(`${script} ended with ${code}:\n${output.slice(-4000)}`)));
	});
}

/** Send a signed webhook to the HTTP server of the Instance program; resolve its HTTP status. */
async function sendWebhook(event: string, payload: Record<string, unknown>, delivery: string): Promise<number> {
	const body = JSON.stringify(payload);
	const response = await fetch(new URL("/webhooks/github", serverUrl), {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": event,
			"x-github-delivery": delivery,
			"x-hub-signature-256": await signPayload(SECRET, body),
		},
		body,
	});
	return response.status;
}

const startNode = async () => (await child("test/harness/rivet-node.ts", /connected|runner.*started|Rivet node/i)).process;

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "open-ship-rivet-"));
	forge = new FakeForge();
	plane = await FakeControlPlane.start();
	api = new FakeGitHubRestApi(forge, (authorization) => plane.accepts(authorization));
	await api.start();
	models = new OpenAICompatibleServer();
	const modelUrl = await models.start();
	const configPath = join(folder, "open-ship.yml");
	await writeFile(
		configPath,
		stringify({
			data_dir: join(folder, "data"),
			server: { host: "127.0.0.1", port: 0 },
			github: { base_url: api.url, token_broker: { url: plane.url, token_env: "OPEN_SHIP_BROKER_TOKEN" }, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" },
			credentials: { local: { type: "api_key", env: "LOCAL_MODEL_KEY" } },
			providers: { local: { base_url: modelUrl, api: "openai-completions" } },
			model_roles: {
				lens: { provider: "local", model: "scripted", credential: "local" },
				verifier: { provider: "local", model: "scripted", credential: "local" },
			},
			repos: [REPO],
			sandbox: { backend: "local", allow_unsafe_local: true },
			review: { level: "quick" },
		}),
	);
	env = {
		...process.env,
		OPEN_SHIP_TEST_CONFIG: configPath,
		OPEN_SHIP_BROKER_TOKEN: plane.instanceToken,
		GITHUB_WEBHOOK_SECRET: SECRET,
		LOCAL_MODEL_KEY: "local-key",
		ALCHEMY_STACK_NAME: "open-ship",
		ALCHEMY_STAGE: "test",
		RIVET_ENDPOINT: ENDPOINT,
		RIVET_TOKEN: TOKEN,
		RIVET_NAMESPACE: "open-ship",
		RIVET_POOL: "default",
	};
	const data = join(folder, "rivet");
	engine = spawn(getEnginePath(), [], {
		env: {
			...process.env,
			RIVET__AUTH__ADMIN_TOKEN: TOKEN,
			RIVET__STORAGE__LOG_DIRECTORY: data,
			RIVET__STORAGE__AUTO_PROVISION_PARTITIONS: "true",
			RIVET__OBJECT_STORAGE__PRIMARY__FILE_SYSTEM__PATH: join(data, "objects"),
			RIVET__TELEMETRY__ENABLED: "false",
			// The engine notices a killed node after 5 s; the default is about 45 s.
			RIVET__PEGBOARD__NODE_LOST_THRESHOLD: "5000",
		},
		stdio: "ignore",
	});
	await until(async () => (await fetch(`${ENDPOINT}/health`)).ok, 30_000, "the Rivet engine");
	await until(async () => (await rivet("/namespaces", { method: "POST", body: JSON.stringify({ name: "open-ship" }) })).ok, 30_000, "the namespace");
	await rivet("/pools/default?namespace=open-ship", { method: "PUT", body: "{}" });
	node = await startNode();
	const started = await child("test/harness/rivet-server.ts", /listening (\S+)/);
	server = started.process;
	serverUrl = started.match[1]!;
}, 120_000);

afterAll(async () => {
	for (const process of [server, node]) process?.kill("SIGKILL");
	engine?.kill("SIGTERM");
	await models?.close();
	await api?.stop();
	await plane?.stop();
	await forge?.dispose();
	if (folder) await rm(folder, { recursive: true, force: true });
});

it("continues a Review Run that a restart cuts off during verification, and posts its Finding once", async () => {
	forge.setRepoConfig(REPO, { review: { trigger: "once" } });
	const pr = await forge.addGitPullRequest({ repo: REPO, number: 1 }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
	models.replyWithToolCall("submit_findings", {
		findings: [{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1, so sum([]) is 1." }],
	});
	// The Lens answers; the verifier waits for an answer that never comes.
	const verifying = models.hold(1);

	const body = JSON.stringify(pullRequestPayload("opened", pr));
	const response = await fetch(new URL("/webhooks/github", serverUrl), {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": "pull_request",
			"x-github-delivery": "delivery-1",
			"x-hub-signature-256": await signPayload(SECRET, body),
		},
		body,
	});
	expect(response.status).toBe(202);
	let reached = false;
	void verifying.reached.then(() => (reached = true));
	await until(() => reached, 60_000, "the model call of the verifier");

	node!.kill("SIGKILL");
	models.replyWithToolCall("submit_verdict", { verdict: "confirmed", severity: "important", reason: "sum([]) returns 1." });
	node = await startNode();

	await until(() => forge.reviews(REPO, 1).length > 0, 120_000, "the review on the pull request");
	await until(() => forge.checks(REPO).some((c) => c.name === "Open Ship Review" && c.status === "completed"), 30_000, "the completed Review Check");
	const reviews = forge.reviews(REPO, 1);
	expect(reviews).toHaveLength(1);
	expect(reviews[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	expect(forge.checks(REPO).filter((c) => c.name === "Open Ship Review")).toHaveLength(1);
	const lensCalls = models.requests.filter((r) => JSON.stringify(r.body.messages).includes("Lens: general"));
	expect(lensCalls).toHaveLength(1);
}, 300_000);

it("wakes an Approvals evaluation that sleeps across a restart at the end of its max_age", async () => {
	forge.setRepoConfig(REPO, { review: { trigger: "manual" } });
	forge.setPolicy(REPO, {
		version: 1,
		mode: "enforce",
		rules: [{ purpose: "Code", paths: ["**"], verdict: { open_ship: "approves", seats: [{ count: 1, from: ["humans", "!pr/authors"] }], max_age: "1m" } }],
	});
	const pr = forge.addPullRequest({ repo: REPO, number: 2 });
	const approvalsCheck = () => forge.checks(REPO).find((c) => c.headSha === pr.headSha && c.name === "Open Ship Approvals");
	expect(await sendWebhook("pull_request", pullRequestPayload("opened", pr), "delivery-2")).toBe(202);
	const review = forge.addSubmittedReview(pr, { author: "maintainer", state: "approved" });
	const payload = pullRequestReviewPayload("submitted", pr, { id: review.id, author: "maintainer", authorType: "User", state: "APPROVED", commitId: review.commitId });
	expect(await sendWebhook("pull_request_review", payload, "delivery-3")).toBe(202);
	await until(() => approvalsCheck()?.output?.title === "Passed and approved by Open Ship", 60_000, "the passed Approvals Check");
	const approved = Date.now();

	// The evaluation of the approval sleeps until its max_age runs out. The node that hosts it ends, and a new one takes over.
	node!.kill("SIGKILL");
	node = await startNode();

	await until(() => approvalsCheck()?.output?.title === "Results are older than the policy allows", 150_000, "the Approvals Check after max_age");
	expect(Date.now() - approved).toBeGreaterThanOrEqual(55_000);
	expect(approvalsCheck()?.conclusion).toBe("failure");
}, 300_000);

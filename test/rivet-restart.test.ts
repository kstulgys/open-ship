// A Review Run and a Steward round that a restart cuts off continue on the local Rivet host. The test starts the Rivet
// engine (see harness/rivet-engine.ts), a node of its pool and `open-ship serve`, each in a process of its own. The fake
// Forge, its GitHub API and the model server run in the test process. The node is killed with SIGKILL while an agent
// waits for its model, and a new node takes over.
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { stringify } from "yaml";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { FakeGitHubRestApi } from "./harness/fake-github-rest-api.ts";
import { OpenAICompatibleServer } from "./harness/openai-compatible-server.ts";
import { RivetEngine, stopProcess } from "./harness/rivet-engine.ts";
import { issueCommentPayload, pullRequestPayload, signPayload } from "./harness/webhooks.ts";

const SECRET = "test-webhook-secret";
const REPO = "acme/app";
const BASE_SUM = "export function sum(values: number[]): number {\n\tlet total = 0;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const BROKEN_SUM = BASE_SUM.replace("let total = 0;", "let total = 1;");

let folder: string;
let engine: RivetEngine;
let node: ChildProcess | undefined;
let serverUrl: string;
let forge: FakeForge;
let plane: FakeControlPlane;
let api: FakeGitHubRestApi;
let models: OpenAICompatibleServer;
let env: Record<string, string | undefined>;

/** Send a signed webhook to `open-ship serve`; resolve its HTTP status. */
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
				steward: { provider: "local", model: "scripted", credential: "local" },
			},
			repos: [REPO],
			sandbox: { backend: "local", allow_unsafe_local: true },
			review: { level: "quick" },
		}),
	);
	// The engine notices a killed node after 5 s.
	engine = await RivetEngine.start(folder, { nodeLostMs: 5_000 });
	env = {
		...process.env,
		...engine.env,
		OPEN_SHIP_CONFIG: configPath,
		OPEN_SHIP_BROKER_TOKEN: plane.instanceToken,
		GITHUB_WEBHOOK_SECRET: SECRET,
		LOCAL_MODEL_KEY: "local-key",
	};
	node = await engine.startNode(env);
	const served = await engine.spawn(["src/cli.ts", "serve"], env, /listening on (\S+)/);
	serverUrl = served.match[1]!;
}, 120_000);

afterAll(async () => {
	await engine?.stop();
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

	expect(await sendWebhook("pull_request", pullRequestPayload("opened", pr), "delivery-1")).toBe(202);
	let reached = false;
	void verifying.reached.then(() => (reached = true));
	await engine.until(() => reached, 60_000, "the model call of the verifier");

	await stopProcess(node);
	// The verifier of the new node gives another severity than the Lens, so the Finding shows which one it took.
	models.replyWithToolCall("submit_verdict", { verdict: "confirmed", severity: "nit", reason: "sum([]) returns 1." });
	node = await engine.startNode(env);

	// The objects of the killed node move to the new node one at a time, about 30 s apart: about 65 s in all on a
	// quiet machine, and more under load.
	await engine.until(() => forge.reviews(REPO, 1).length > 0, 220_000, "the review on the pull request");
	await engine.until(() => forge.checks(REPO).some((c) => c.name === "Open Ship Review" && c.status === "completed"), 30_000, "the completed Review Check");
	const reviews = forge.reviews(REPO, 1);
	expect(reviews).toHaveLength(1);
	expect(reviews[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	// The Finding has the verdict of the verifier after the SIGKILL: its severity, and no note of a missing verdict.
	expect(reviews[0]!.comments[0]!.body).toContain("**Nit**");
	const checks = forge.checks(REPO).filter((c) => c.name === "Open Ship Review");
	expect(checks).toHaveLength(1);
	expect(checks[0]!.output?.summary).toContain("Nit (1)");
	expect(checks[0]!.output?.summary).not.toContain("gave no verdict");
	const lensCalls = models.requests.filter((r) => JSON.stringify(r.body.messages).includes("Lens: general"));
	expect(lensCalls).toHaveLength(1);
}, 360_000);

it("continues a Steward round that a restart cuts off, and pushes its fix once", async () => {
	forge.setRepoConfig(REPO, { review: { trigger: "manual" }, steward: { mode: "manual" } });
	const pr = await forge.addGitPullRequest({ repo: REPO, number: 2, baseRef: "release" }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
	forge.addCheckFailure(REPO, pr.headSha, { name: "test", log: "FAIL test/sum.test.ts > sum of no values\nexpected 1 to be 0" });
	// A reply that the Review test queued and no request took must not answer the round.
	models.clearReplies();
	const before = models.requests.length;
	// The round edits the file; its next model call waits for an answer that never comes.
	models.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
	const fixing = models.hold(1);

	expect(await sendWebhook("issue_comment", issueCommentPayload(pr, "@open-ship steward", { login: "alice", type: "User" }, 701), "delivery-2")).toBe(202);
	let reached = false;
	void fixing.reached.then(() => (reached = true));
	await engine.until(() => reached, 120_000, "the second model call of the Steward round").catch((error: Error) => {
		const said = forge.comments(REPO, pr.number).map((c) => c.body).join("\n---\n");
		throw new Error(`${error.message.slice(0, 200)}\n${models.requests.length - before} model requests of the round. Comments:\n${said}`);
	});

	await stopProcess(node);
	models.replyWithToolCall("push", { message: "Start the sum at 0" });
	models.replyWithToolCall("finish_steward", { summary: "The total starts at 0 now." });
	node = await engine.startNode(env);

	await engine.until(async () => (await forge.commitsSince(REPO, pr.headRef, pr.headSha)).length > 0, 220_000, "the push of the Steward");
	await engine.until(() => forge.comments(REPO, pr.number).some((c) => /git revert/.test(c.body)), 60_000, "the comment on the push");
	// A round that ran twice would push a second commit or post a second comment on its push.
	await new Promise((resolve) => setTimeout(resolve, 5_000));
	const commits = await forge.commitsSince(REPO, pr.headRef, pr.headSha);
	expect(commits).toHaveLength(1);
	expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
	expect(await forge.fileAt(REPO, commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
	expect(forge.comments(REPO, pr.number).filter((c) => /git revert/.test(c.body))).toHaveLength(1);
}, 400_000);

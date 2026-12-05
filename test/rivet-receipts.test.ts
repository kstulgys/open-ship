// The receipt window of a webhook delivery on the local Rivet host. The platform keeps the receipt of each command for a
// window (`RECEIPT_WINDOW` of `rivetProgram`, 30 days), and a delivery is a command whose ID is the delivery ID. So a
// redelivery inside the window decides nothing, and a redelivery after the window is received again. The node of this
// test keeps receipts for 20 s, so the test sees the window end. The platform deletes a receipt past its window when
// the same object keeps a later receipt, so the test sends another delivery on the pull request first.
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { stringify } from "yaml";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { FakeGitHubRestApi } from "./harness/fake-github-rest-api.ts";
import { RivetEngine } from "./harness/rivet-engine.ts";
import { issueCommentPayload, signPayload } from "./harness/webhooks.ts";

const SECRET = "test-webhook-secret";
const REPO = "acme/app";
const WINDOW_MS = 20_000;
const ALICE = { login: "alice", type: "User" } as const;

let folder: string;
let engine: RivetEngine;
let node: ChildProcess | undefined;
let serverUrl: string;
let forge: FakeForge;
let plane: FakeControlPlane;
let api: FakeGitHubRestApi;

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until the Instance makes no GitHub API call for 2 s; resolve the number of calls then. */
async function quiet(): Promise<number> {
	let calls = api.calls;
	for (;;) {
		await sleep(2_000);
		if (api.calls === calls) return calls;
		calls = api.calls;
	}
}

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "open-ship-receipts-"));
	forge = new FakeForge();
	plane = await FakeControlPlane.start();
	api = new FakeGitHubRestApi(forge, (authorization) => plane.accepts(authorization));
	await api.start();
	const configPath = join(folder, "open-ship.yml");
	await writeFile(
		configPath,
		stringify({
			data_dir: join(folder, "data"),
			server: { host: "127.0.0.1", port: 0 },
			github: { base_url: api.url, token_broker: { url: plane.url, token_env: "OPEN_SHIP_BROKER_TOKEN" }, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" },
			// The config needs the lens role. No test here calls a model.
			credentials: { local: { type: "api_key", env: "LOCAL_MODEL_KEY" } },
			providers: { local: { base_url: "http://127.0.0.1:9/v1", api: "openai-completions" } },
			model_roles: { lens: { provider: "local", model: "none", credential: "local" } },
			repos: [REPO],
			sandbox: { backend: "local", allow_unsafe_local: true },
		}),
	);
	engine = await RivetEngine.start(folder);
	const env = {
		...process.env,
		...engine.env,
		OPEN_SHIP_CONFIG: configPath,
		OPEN_SHIP_BROKER_TOKEN: plane.instanceToken,
		GITHUB_WEBHOOK_SECRET: SECRET,
		LOCAL_MODEL_KEY: "local-key",
	};
	node = await engine.startNode({ ...env, RECEIPT_WINDOW: `${WINDOW_MS / 1000} seconds` });
	const served = await engine.spawn(["src/cli.ts", "serve"], env, /listening on (\S+)/);
	serverUrl = served.match[1]!;
}, 120_000);

afterAll(async () => {
	await engine?.stop();
	await api?.stop();
	await plane?.stop();
	await forge?.dispose();
	if (folder) await rm(folder, { recursive: true, force: true });
});

it("ignores a redelivery inside the receipt window, and receives it again after the window ends", async () => {
	// With the Steward off, `@open-ship steward` gets a reaction and one comment that says so, and no model call.
	forge.setRepoConfig(REPO, { review: { trigger: "manual" }, steward: { mode: "off" } });
	const pr = forge.addPullRequest({ repo: REPO, number: 1 });
	const first = issueCommentPayload(pr, "@open-ship steward", ALICE, 801);
	expect(await sendWebhook("issue_comment", first, "delivery-1")).toBe(202);
	await engine.until(() => forge.reactions(REPO, 801).length > 0, 120_000, "the reaction on the first comment");
	const receivedAt = Date.now();
	const afterFirst = await quiet();

	// Inside the window, the inbox has the receipt of delivery-1: the redelivery makes no GitHub call.
	expect(await sendWebhook("issue_comment", first, "delivery-1")).toBe(202);
	await sleep(3_000);
	expect(Date.now() - receivedAt).toBeLessThan(WINDOW_MS);
	expect(api.calls).toBe(afterFirst);

	// After the window, the receipt of a later delivery on the pull request deletes the receipt of delivery-1.
	await sleep(receivedAt + WINDOW_MS + 1_000 - Date.now());
	expect(await sendWebhook("issue_comment", issueCommentPayload(pr, "@open-ship steward", ALICE, 802), "delivery-2")).toBe(202);
	await engine.until(() => forge.reactions(REPO, 802).length > 0, 60_000, "the reaction on the second comment");
	const afterSecond = await quiet();

	// The inbox receives delivery-1 again, and the Dispatcher asks GitHub again.
	expect(await sendWebhook("issue_comment", first, "delivery-1")).toBe(202);
	await engine.until(() => api.calls > afterSecond, 60_000, "the GitHub calls of the redelivery");
	await quiet();
	// The comment of the Steward that is off has a marker, so it goes out once.
	expect(forge.comments(REPO, 1)).toHaveLength(1);
	expect(forge.reactions(REPO, 801)).toEqual(["confused"]);
}, 240_000);

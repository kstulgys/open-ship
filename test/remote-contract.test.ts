// Contract tests: the remote Sandbox backend against a real Sandbox service that talks the protocol of
// docs/steward/remote-sandbox-protocol.md. Opt-in and local only (never GitHub Actions). Run:
// OPEN_SHIP_REMOTE_CONTRACT=1 OPEN_SHIP_REMOTE_URL=<url> REMOTE_SANDBOX_TOKEN=<token> bun run test test/remote-contract.test.ts
// Without REMOTE_SANDBOX_TOKEN, only the wrong-token check runs. Each test destroys the Sandboxes that it creates.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const ENABLED = process.env.OPEN_SHIP_REMOTE_CONTRACT === "1";
const URL = (process.env.OPEN_SHIP_REMOTE_URL ?? "").replace(/\/+$/, "");
const TOKEN = process.env.REMOTE_SANDBOX_TOKEN ?? "";
const SLOW = 300_000;
const MIB = 1024 * 1024;

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/**
 * A bash command that prints network-reached when the Sandbox can open a TCP connection to example.com on port 443,
 * and network-blocked when it cannot. It calls no GitHub host: only test/github-contract.test.ts may call real GitHub.
 */
const NETWORK_PROBE =
	"timeout 30 bash -c 'exec 3<>/dev/tcp/example.com/443' >/dev/null 2>&1 && echo network-reached || echo network-blocked";

async function failingPullRequest(instance: TestInstance, number: number, base: Record<string, string> = {}): Promise<FakePullRequest> {
	const pr = await instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM, ...base }, head: { "src/sum.ts": BROKEN_SUM } },
	);
	instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

function onRemote(sandbox: Record<string, unknown>, env: Record<string, string>): TestInstanceOptions {
	return {
		config: (c) => (c.sandbox = { backend: "remote", remote: { url: URL }, ...sandbox }),
		env: { REMOTE_SANDBOX_TOKEN: TOKEN, ...env },
	};
}

/** The ids of the Sandboxes on the service, from the list call of the protocol. */
async function sandboxIds(): Promise<string[]> {
	const response = await fetch(`${URL}/v1/sandboxes`, { headers: { authorization: `Bearer ${TOKEN}` } });
	if (!response.ok) throw new Error(`GET /v1/sandboxes: ${response.status}`);
	return ((await response.json()) as { sandboxes: { id: string }[] }).sandboxes.map((s) => s.id);
}

describe.skipIf(!ENABLED).each(RUNTIMES)("remote Sandbox backend contract (real Sandbox service) (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	/** The Sandboxes that were on the service before these tests. The tests leave them alone. */
	let before: string[] = [];
	beforeAll(async () => {
		if (!URL) throw new Error("Set OPEN_SHIP_REMOTE_URL to the base URL of the Sandbox service");
		if (TOKEN) before = await sandboxIds();
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});
	// A test that fails half-way can leave its Sandbox: destroy each Sandbox that these tests made.
	afterAll(async () => {
		if (!TOKEN || !URL) return;
		for (const id of await sandboxIds()) {
			if (before.includes(id)) continue;
			await fetch(`${URL}/v1/sandboxes/${encodeURIComponent(id)}`, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` } }).catch(
				() => undefined,
			);
		}
	}, SLOW);

	it(
		"prints failing with the error of the service and exits 1 when the token is wrong",
		async () => {
			instance = await startOn({ ...onRemote({}, { REMOTE_SANDBOX_TOKEN: "open-ship-contract-not-a-real-token" }), boot: false });

			const output = await instance.checkConfigOutput();

			expect(output.stdout).toMatch(/Sandbox backend remote on \S+, environment default: failing: Remote Sandbox API error 401: /);
			expect(output.code).toBe(1);
		},
		SLOW,
	);

	it.skipIf(!TOKEN)(
		"creates and destroys one Sandbox in the backend check",
		async () => {
			instance = await startOn({ ...onRemote({}, {}), boot: false });

			const output = await instance.checkConfigOutput();

			expect(output.stdout).toMatch(/Sandbox backend remote on \S+, environment default: working, git version \d/);
			expect(output.code).toBe(0);
			expect((await sandboxIds()).filter((id) => id.startsWith("check-") && !before.includes(id))).toEqual([]);
		},
		SLOW,
	);

	it.skipIf(!TOKEN)(
		"runs a Steward round with a code bundle over 16 MiB that clones, runs a command and commits, and the Instance pushes the commit",
		async () => {
			instance = await startOn(onRemote({}, {}));
			// Random text does not compress, so the code bundle is larger than 16 MiB.
			const pr = await failingPullRequest(instance, 91, { "assets/blob.txt": randomBytes(18 * MIB).toString("base64") });
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: `git log --oneline -1; id -un; ${NETWORK_PROBE}` });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "edit", {
				path: "src/sum.ts",
				edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
			});
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed on the Sandbox service." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, SLOW - 30_000);

			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("network-reached") });
			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			// The round destroys its Sandbox when it ends.
			const left = async () => (await sandboxIds()).filter((id) => id.startsWith("steward-") && !before.includes(id));
			for (let i = 0; i < 30 && (await left()).length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 2_000));
			expect(await left()).toEqual([]);
		},
		SLOW,
	);

	it.skipIf(!TOKEN)(
		"runs the setup script with the variables of the Sandbox environment, stops network calls with network off, and keeps the token out",
		async () => {
			instance = await startOn(
				onRemote(
					{
						environments: {
							ci: { network: "off", env: ["CI_CANARY"], setup: 'printf "setup saw %s" "$CI_CANARY" > "$HOME/setup.txt"\n' },
						},
						default_environment: "ci",
					},
					{ CI_CANARY: "canary-remote-variable-1" },
				),
			);
			const pr = await failingPullRequest(instance, 92);
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: `cat "$HOME/setup.txt"; echo; env; ${NETWORK_PROBE}` });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked on the Sandbox service." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, SLOW - 30_000);

			const text = seen[0]!.text;
			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false });
			expect(text).toContain("setup saw canary-remote-variable-1");
			expect(text).toContain("CI_CANARY=canary-remote-variable-1");
			expect(text).toContain("network-blocked");
			expect(text).not.toContain("REMOTE_SANDBOX_TOKEN");
			expect(text).not.toContain(TOKEN);
		},
		SLOW,
	);
});

// Contract tests: the e2b Sandbox backend against real E2B. Opt-in and local only (never GitHub Actions).
// Run: OPEN_SHIP_E2B_CONTRACT=1 E2B_API_KEY=<key> bun run test test/e2b-contract.test.ts
// Without E2B_API_KEY, only the wrong-key check runs. Each test removes the E2B Sandboxes that it starts.
import { Sandbox as E2bSandbox } from "e2b";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const ENABLED = process.env.OPEN_SHIP_E2B_CONTRACT === "1";
const KEY = process.env.E2B_API_KEY ?? "";
const SLOW = 300_000;

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/**
 * A bash command that prints network-reached when the Sandbox can open a TCP connection to example.com on port 443, and
 * network-blocked when it cannot. It calls no GitHub host: only test/github-contract.test.ts may call real GitHub.
 */
const NETWORK_PROBE =
	"timeout 30 bash -c 'exec 3<>/dev/tcp/example.com/443' >/dev/null 2>&1 && echo network-reached || echo network-blocked";

async function failingPullRequest(instance: TestInstance, number: number): Promise<FakePullRequest> {
	const pr = await instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
	);
	instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

function onE2b(sandbox: Record<string, unknown>, env: Record<string, string>): TestInstanceOptions {
	return { config: (c) => (c.sandbox = { backend: "e2b", ...sandbox }), env: { E2B_API_KEY: KEY, ...env } };
}

/** The running E2B Sandboxes that Open Ship started, by the Sandbox id that it gave them. */
async function openShipSandboxes(): Promise<string[]> {
	const items = await E2bSandbox.list({ apiKey: KEY, query: { state: ["running"] } }).nextItems();
	return items.map((s) => s.metadata["open-ship.sandbox"]).filter((id): id is string => id !== undefined);
}

describe.skipIf(!ENABLED).each(RUNTIMES)("e2b Sandbox backend contract (real E2B) (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it(
		"prints failing with the E2B error and exits 1 when the E2B key is wrong",
		async () => {
			instance = await startOn({ ...onE2b({}, { E2B_API_KEY: "e2b_0000000000000000000000000000000000000000" }), boot: false });

			const output = await instance.checkConfigOutput();

			expect(output.stdout).toMatch(/Sandbox backend e2b, environment default: failing: .*(401|[Uu]nauthori[sz]ed|API key)/);
			expect(output.code).toBe(1);
		},
		SLOW,
	);

	it.skipIf(!KEY)(
		"starts and removes one E2B Sandbox in the backend check",
		async () => {
			instance = await startOn({ ...onE2b({}, {}), boot: false });

			const output = await instance.checkConfigOutput();

			expect(output.stdout).toMatch(/Sandbox backend e2b, environment default: working, git version \d/);
			expect(output.code).toBe(0);
			expect((await openShipSandboxes()).filter((id) => id.startsWith("check-"))).toEqual([]);
		},
		SLOW,
	);

	it.skipIf(!KEY)(
		"runs a Steward round that clones, runs a command and commits, and the Instance pushes the commit",
		async () => {
			instance = await startOn(onE2b({}, {}));
			const pr = await failingPullRequest(instance, 51);
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: `git log --oneline -1; ${NETWORK_PROBE}` });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "edit", {
				path: "src/sum.ts",
				edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
			});
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed on E2B." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, SLOW - 30_000);

			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("network-reached") });
			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
		},
		SLOW,
	);

	it.skipIf(!KEY)(
		"runs the setup script with the variables of the Sandbox environment, stops network calls with network off, and keeps the E2B key out",
		async () => {
			instance = await startOn(
				onE2b(
					{
						environments: {
							ci: { network: "off", env: ["CI_CANARY"], setup: 'printf "setup saw %s" "$CI_CANARY" > "$HOME/setup.txt"\n' },
						},
						default_environment: "ci",
					},
					{ CI_CANARY: "canary-e2b-variable-1" },
				),
			);
			const pr = await failingPullRequest(instance, 52);
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: `cat "$HOME/setup.txt"; echo; env; ${NETWORK_PROBE}` });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked on E2B." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, SLOW - 30_000);

			const text = seen[0]!.text;
			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false });
			expect(text).toContain("setup saw canary-e2b-variable-1");
			expect(text).toContain("CI_CANARY=canary-e2b-variable-1");
			expect(text).toContain("network-blocked");
			expect(text).not.toContain("E2B_API_KEY");
			expect(text).not.toContain(KEY);
		},
		SLOW,
	);
});

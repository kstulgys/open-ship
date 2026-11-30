// The remote Sandbox backend in Steward rounds, on the fake Sandbox service of test/harness/fake-remote-sandboxes.ts. The
// fake runs each command on the test host, so the code bundle, the setup script and the pi-env daemon really run. The
// opt-in test against a real service is in test/remote-contract.test.ts.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakeForge, FakePullRequest } from "./harness/fake-forge.ts";
import { FakeRemoteSandboxes } from "./harness/fake-remote-sandboxes.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

const TOKEN = "remote-sandbox-token-for-round-tests";
const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const MIB = 1024 * 1024;

async function failingPullRequest(forge: FakeForge, number: number, base: Record<string, string> = {}): Promise<FakePullRequest> {
	const pr = await forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM, ...base }, head: { "src/sum.ts": BROKEN_SUM } },
	);
	forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

describe("Steward rounds on the remote backend (fake Sandbox service)", () => {
	let instance: TestInstance | undefined;
	let service: FakeRemoteSandboxes;
	beforeEach(async () => {
		service = await FakeRemoteSandboxes.start(TOKEN);
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await service.close();
	});

	function onRemote(sandbox: Record<string, unknown> = {}, env: Record<string, string> = {}): TestInstanceOptions {
		return {
			config: (c) => (c.sandbox = { backend: "remote", remote: { url: service.url }, ...sandbox }),
			env: { REMOTE_SANDBOX_TOKEN: TOKEN, ...env },
		};
	}

	const stewardSandboxes = () => service.created.filter((c) => c.id.startsWith("steward-"));

	it(
		"creates the Sandbox with the setup script, network and variables, runs the round, pushes the fix and destroys the Sandbox",
		async () => {
			const setup = 'printf "setup saw %s" "$CI_CANARY" > "$HOME/setup.txt"\n';
			instance = await TestInstance.start(
				onRemote({ environments: { ci: { env: ["CI_CANARY"], setup } }, default_environment: "ci" }, { CI_CANARY: "canary-remote-variable-1" }),
			);
			// Random text does not compress, so the code bundle is larger than 16 MiB.
			const pr = await failingPullRequest(instance.forge, 81, { "assets/blob.txt": randomBytes(18 * MIB).toString("base64") });
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: 'git log --oneline -1; cat "$HOME/setup.txt"; echo; env' });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "edit", {
				path: "src/sum.ts",
				edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
			});
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed on the remote service." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, 60_000);
			await instance.forge.waitFor(() => stewardSandboxes().length > 0 && service.live().length === 0, 30_000);

			const text = seen[0]!.text;
			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false });
			expect(text).toContain("Change for pull request 81");
			expect(text).toContain("setup saw canary-remote-variable-1");
			expect(text).toContain("CI_CANARY=canary-remote-variable-1");
			expect(text).not.toContain("REMOTE_SANDBOX_TOKEN");
			expect(text).not.toContain(TOKEN);
			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			expect(stewardSandboxes()).toEqual([
				{ id: expect.stringMatching(/^steward-/), environment: { name: "ci", setup, network: "on", env: { CI_CANARY: "canary-remote-variable-1" } } },
			]);
			expect(service.destroyed).toEqual([stewardSandboxes()[0]!.id]);
			// The token goes only in the Authorization header: never in a body, an exec request or a command.
			expect(new Set(service.authorizations)).toEqual(new Set([`Bearer ${TOKEN}`]));
			for (const body of service.bodies) expect(body).not.toContain(TOKEN);
			for (const exec of service.execs) {
				expect(exec.url).not.toContain(TOKEN);
				expect(exec.argv.join(" ")).not.toContain(TOKEN);
			}
		},
		120_000,
	);

	it(
		"sends network off to the service when the Sandbox environment turns the network off, and the round runs",
		async () => {
			instance = await TestInstance.start(onRemote({ environments: { ci: { network: "off" } }, default_environment: "ci" }));
			const pr = await failingPullRequest(instance.forge, 82);
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: "git log --oneline -1" });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked with the network off." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, 60_000);

			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("Change for pull request 82") });
			expect(stewardSandboxes()).toHaveLength(1);
			expect(stewardSandboxes()[0]!.environment).toMatchObject({ name: "ci", network: "off" });
		},
		120_000,
	);

	it(
		"stops the round before the model runs and posts an error comment when the service does not report the network off",
		async () => {
			instance = await TestInstance.start(onRemote({ environments: { ci: { network: "off" } }, default_environment: "ci" }));
			service.reportedNetwork = "on";
			const pr = await failingPullRequest(instance.forge, 83);
			instance.steward.replyWithToolCall("bash", { command: "echo the model ran" });

			await instance.sendComment(pr, "@open-ship steward");
			const failed = (body: string) => body.includes("failed with an error");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => failed(c.body)), 60_000);
			await instance.forge.waitFor(() => stewardSandboxes().length > 0 && service.live().length === 0, 30_000);

			expect(instance.steward.calls).toBe(0);
			const comment = instance.forge.comments(pr.repo, pr.number).find((c) => failed(c.body))!;
			expect(comment.body).toContain("network: off, but the Sandbox service reports network on");
			expect(service.execs).toEqual([]);
			expect(await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha)).toEqual([]);
		},
		120_000,
	);

	it(
		"sends size large in the create request when the Repo config on the base branch sets steward.sandbox_size: large",
		async () => {
			instance = await TestInstance.start(onRemote());
			const pr = await failingPullRequest(instance.forge, 88);
			instance.forge.setFile("acme/app", pr.baseRef, ".open-ship/config.yml", "steward:\n  mode: manual\n  sandbox_size: large\n");
			instance.steward.replyWithToolCall("finish_steward", { summary: "Looked in a large Sandbox." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, 60_000);

			expect(stewardSandboxes()).toEqual([{ id: expect.stringMatching(/^steward-/), environment: expect.objectContaining({ name: "default" }), size: "large" }]);
		},
		120_000,
	);

	it(
		"sends no size in the create request when the Repo config has no steward.sandbox_size",
		async () => {
			instance = await TestInstance.start(onRemote());
			const pr = await failingPullRequest(instance.forge, 89);
			instance.forge.setFile("acme/app", pr.baseRef, ".open-ship/config.yml", "steward:\n  mode: manual\n");
			instance.steward.replyWithToolCall("finish_steward", { summary: "Looked in a standard Sandbox." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, 60_000);

			expect(stewardSandboxes()).toHaveLength(1);
			expect(stewardSandboxes()[0]).not.toHaveProperty("size");
			const create = service.bodies.map((b) => JSON.parse(b || "null") as Record<string, unknown> | null).find((b) => String(b?.id).startsWith("steward-"));
			expect(create).not.toHaveProperty("size");
		},
		120_000,
	);


	it(
		"sends size small for the merge of update_branch: behind, which runs only git, also when the Repo config asks for large",
		async () => {
			instance = await TestInstance.start(onRemote());
			instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual", update_branch: "behind", sandbox_size: "large" } });
			const pr = await instance.forge.addGitPullRequest(
				{ repo: "acme/app", number: 90 },
				{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BASE_SUM.replace("0);", "0) + 0;") } },
			);
			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).some((c) => /waits for/i.test(c.body)), 60_000);

			await instance.forge.commitToBranch("acme/app", "main", { "README.md": "# app\n\nMore.\n" }, "Extend the README");
			await instance.sendPush("acme/app", "main");
			await instance.forge.waitFor((f) => f.pushes.length === 1, 60_000);

			expect(instance.steward.calls).toBe(0);
			expect(stewardSandboxes()).toEqual([{ id: expect.stringMatching(/^steward-/), environment: expect.objectContaining({ setup: null }), size: "small" }]);
		},
		120_000,
	);

	it(
		"retries a create that gets 429 after its Retry-After time, makes the Sandbox and runs the round",
		async () => {
			instance = await TestInstance.start(onRemote());
			service.now = () => instance!.clock.now();
			service.refuseCreates = 1;
			service.retryAfter = "120";
			const pr = await failingPullRequest(instance.forge, 85);
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", { command: "git log --oneline -1" });
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked after a 429." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor(() => service.createRequests.length === 1, 60_000);
			// The Instance clock moves 30 seconds at each look, so the retry comes when the clock passes the Retry-After time.
			await instance.forge.waitFor(() => {
				instance!.clock.advance(30_000);
				return service.createRequests.length === 2;
			}, 60_000);
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, 60_000);

			const [refused, made] = service.createRequests;
			expect(refused).toMatchObject({ id: expect.stringMatching(/^steward-/), status: 429 });
			expect(made).toMatchObject({ id: refused!.id, status: 201 });
			expect(made!.at - refused!.at).toBeGreaterThanOrEqual(120_000);
			expect(made!.at - refused!.at).toBeLessThan(10 * 60_000);
			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("Change for pull request 85") });
			expect(instance.forge.comments(pr.repo, pr.number).some((c) => c.body.includes("failed with an error"))).toBe(false);
		},
		120_000,
	);

	it(
		"reads a Retry-After date against the Instance clock",
		async () => {
			instance = await TestInstance.start(onRemote());
			// The Instance clock is one hour ahead of the system clock, so a wait read against the system clock is past 30 minutes.
			instance.clock.advance(60 * 60_000);
			service.now = () => instance!.clock.now();
			service.refuseCreates = 1;
			service.retryAfter = new Date(instance.clock.now() + 121_000).toUTCString();
			const pr = await failingPullRequest(instance.forge, 87);
			instance.steward.replyWithToolCall("finish_steward", { summary: "Looked after a 429." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor(() => service.createRequests.length === 1, 60_000);
			await instance.forge.waitFor(() => {
				instance!.clock.advance(30_000);
				return service.createRequests.length === 2 || instance!.forge.comments(pr.repo, pr.number).length > 0;
			}, 60_000);

			const [refused, made] = service.createRequests;
			expect(made).toMatchObject({ id: refused!.id, status: 201 });
			expect(made!.at - refused!.at).toBeGreaterThanOrEqual(120_000);
			expect(made!.at - refused!.at).toBeLessThan(10 * 60_000);
		},
		120_000,
	);

	it(
		"fails the round with the 429 when the service refuses the create for 30 minutes",
		async () => {
			instance = await TestInstance.start(onRemote());
			service.now = () => instance!.clock.now();
			service.refuseCreates = Number.POSITIVE_INFINITY;
			service.retryAfter = "600";
			const pr = await failingPullRequest(instance.forge, 86);
			instance.steward.replyWithToolCall("bash", { command: "echo the model ran" });

			await instance.sendComment(pr, "@open-ship steward");
			const failed = (body: string) => body.includes("failed with an error");
			await instance.forge.waitFor((f) => {
				instance!.clock.advance(300_000);
				return f.comments(pr.repo, pr.number).some((c) => failed(c.body));
			}, 60_000);

			expect(instance.steward.calls).toBe(0);
			const comment = instance.forge.comments(pr.repo, pr.number).find((c) => failed(c.body))!;
			expect(comment.body).toContain("429");
			expect(service.created).toEqual([]);
			const requests = service.createRequests;
			expect(requests.every((r) => r.status === 429)).toBe(true);
			// One create, then one retry each 10 minutes while the next one still fits in 30 minutes. The Run does not start
			// the 30 minutes again, which would make 6 or more.
			expect(requests.length).toBeGreaterThanOrEqual(3);
			expect(requests.length).toBeLessThanOrEqual(4);
			expect(requests.at(-1)!.at - requests[0]!.at).toBeLessThanOrEqual(30 * 60_000);
		},
		120_000,
	);

	it(
		"continues a round in the same Sandbox after an Instance restart",
		async () => {
			instance = await TestInstance.start(onRemote());
			const pr = await failingPullRequest(instance.forge, 84);
			instance.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
			const hung = instance.steward.hang();

			await instance.sendComment(pr, "@open-ship steward");
			await hung.reached;
			await instance.stop();
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed after a restart." });
			await instance.boot();
			await instance.forge.waitFor((f) => f.pushes.length === 1 && instance!.steward.pending === 0, 60_000);

			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			expect(stewardSandboxes()).toHaveLength(1);
		},
		120_000,
	);
});

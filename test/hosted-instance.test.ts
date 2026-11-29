// A Hosted-style Instance (ADR 0008) from end to end with the fakes: the GitHub token broker of a Control plane gives
// the installation tokens, a remote Sandbox service runs the Steward round, the dashboard takes its sign-in from a
// trusted proxy, and `personal_sign_ins.fallback: none`, so only a Member's Personal sign-in pays for model calls.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { connectPersonalSignIn, PROXY_ENV, proxyBrowser, withProxySignIn } from "./harness/dashboard.ts";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";
import { FakeRemoteSandboxes } from "./harness/fake-remote-sandboxes.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";
const BROKER_TOKEN_ENV = "OPEN_SHIP_BROKER_TOKEN";
const SANDBOX_TOKEN = "remote-sandbox-token-for-hosted-tests";
const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

describe("A Hosted-style Instance", () => {
	let controlPlane: FakeControlPlane;
	let service: FakeRemoteSandboxes;
	let instance: TestInstance | undefined;
	beforeEach(async () => {
		controlPlane = await FakeControlPlane.start();
		service = await FakeRemoteSandboxes.start(SANDBOX_TOKEN);
	});
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await service.close();
		await controlPlane.stop();
	});

	it(
		"runs a Steward round that a Member's Personal sign-in pays for, in a remote Sandbox, and pushes with a brokered token",
		async () => {
			const t = (instance = await TestInstance.start({
				githubApi: controlPlane,
				config: (c) => {
					c.github = { token_broker: { url: controlPlane.url, token_env: BROKER_TOKEN_ENV }, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" };
					c.sandbox = { backend: "remote", remote: { url: service.url } };
					withProxySignIn(c);
					// No Instance Credential: only a Personal sign-in pays.
					c.personal_sign_ins = { fallback: "none" };
					delete c.credentials;
					for (const role of Object.values(c.model_roles)) delete (role as Record<string, unknown>).credential;
					c.model_roles.steward.personal = { "scripted-sub": "scripted-pro" };
				},
				env: {
					...PROXY_ENV,
					[BROKER_TOKEN_ENV]: controlPlane.instanceToken,
					REMOTE_SANDBOX_TOKEN: SANDBOX_TOKEN,
					OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests",
					GITHUB_APP_PRIVATE_KEY: undefined,
					SCRIPTED_API_KEY: undefined,
				},
			}));
			await connectPersonalSignIn(proxyBrowser(t, "alice"), "scripted-sub", "alice");
			t.forge.setRepoConfig(REPO, { steward: { mode: "manual" } });
			t.forge.setPermission(REPO, "alice", "write");
			const pr = await t.forge.addGitPullRequest({ repo: REPO, number: 9 }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
			t.forge.addCheckFailure(REPO, pr.headSha, { name: "test", log: "expected 1 to be 0" });
			t.subscription.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
			t.subscription.replyWithToolCall("push", { message: "Start the sum at 0" });
			t.subscription.replyWithToolCall("finish_steward", { summary: "The total started at 1. It starts at 0 now." });

			await t.sendComment(pr, "@open-ship steward", { author: "alice" });
			await t.forge.waitFor((f) => f.pushes.length === 1 && t.subscription.pending === 0, 60_000).catch((error) => {
				throw new Error(`No push. Unknown routes: ${t.githubApi!.unknown.join(", ")}. Logs:\n${t.logs.join("\n")}`, { cause: error });
			});
			await t.forge.waitFor(() => service.live().length === 0, 30_000);

			const commits = await t.forge.commitsSince(REPO, pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
			// Alice's Personal sign-in paid; the Instance has no Credential that pays.
			expect(new Set(t.subscription.accessTokens)).toEqual(new Set(["access-alice"]));
			expect(t.steward.calls).toBe(0);
			// The round ran in one remote Sandbox, which is gone now.
			const rounds = service.created.filter((c) => c.id.startsWith("steward-"));
			expect(rounds).toHaveLength(1);
			expect(service.destroyed).toEqual([rounds[0]!.id]);
			// Every GitHub call and the git fetch and push carried a token from the broker.
			expect(t.githubApi!.gitCalls).toContainEqual(expect.stringMatching(/git-receive-pack$/));
			expect(t.githubApi!.refused).toEqual([]);
			expect(t.githubApi!.unknown).toEqual([]);
			expect(controlPlane.tokenRequests.length).toBeGreaterThan(0);
		},
		120_000,
	);
});

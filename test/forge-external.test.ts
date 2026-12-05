// The Forge External System: the ops that policies and sagas call on the Forge of an Instance. One set of tests runs
// against the GitHub adapter on the fake GitHub API, and against the stub on the fake Forge: both must answer the same.
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ForgeSystem, forgeOf, type LocalForgeOps } from "../src/forge/forge.external.ts";
import type { Forge as ForgeApi } from "../src/forge/forge.ts";
import { createGitHubForge } from "../src/forge/github.ts";
import { GitHubForgeLive } from "../src/program/forge-live.ts";
import { InstanceRuntimes, type InstanceRuntime } from "../src/program/review-program.ts";
import { ForgeAccessError, isTransientError } from "../src/shared/errors.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { FakeGitHubRestApi } from "./harness/fake-github-rest-api.ts";
import { forgeStub } from "./harness/forge-stub.ts";

const INSTANCE = "acme";
const REPO = { owner: "acme", name: "app" };
const PR = { repo: REPO, number: 7 };

/** A Forge whose `getDefaultBranch` throws `error`, and whose other methods are the ones of `forge`. */
function failing(forge: ForgeApi, error: unknown): ForgeApi {
	return new Proxy(forge, {
		get: (target, property) => {
			if (property === "getDefaultBranch") return async () => Promise.reject(error);
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** The local file and git ops: no test here calls them. */
const local: LocalForgeOps = {
	downloadCommit: () => Promise.reject(new Error("not in this test")),
	exportBranch: () => Promise.reject(new Error("not in this test")),
	releaseBranch: () => Promise.reject(new Error("not in this test")),
	pushCommits: () => Promise.reject(new Error("not in this test")),
};

interface Adapter {
	readonly layer: (wrap: (forge: ForgeApi) => ForgeApi) => Layer.Layer<ForgeSystem>;
	readonly instances: string[];
	close(): Promise<void>;
}

const adapters: Record<string, (fake: FakeForge) => Promise<Adapter>> = {
	async "the GitHub adapter on the fake GitHub API"(fake) {
		const api = new FakeGitHubRestApi(fake, () => false);
		const app = api.serveApp();
		await api.start();
		const github = createGitHubForge({ appId: String(app.id), privateKey: app.pem, webhookSecret: app.webhook_secret, baseUrl: api.url }, { log: () => {} });
		const instances: string[] = [];
		return {
			instances,
			layer: (wrap) =>
				GitHubForgeLive.pipe(
					Layer.provide(
						Layer.succeed(InstanceRuntimes, {
							of: (instance) =>
								Effect.sync(() => {
									instances.push(instance);
									return { forge: wrap(github) } as InstanceRuntime;
								}),
						}),
					),
				),
			close: () => api.stop(),
		};
	},
	async "the stub on the fake Forge"(fake) {
		return { instances: [], layer: (wrap) => forgeStub(wrap(fake)), close: async () => {} };
	},
};

for (const [name, make] of Object.entries(adapters)) {
	describe(`The Forge External System: ${name}`, () => {
		let fake: FakeForge;
		let adapter: Adapter;
		beforeEach(async () => {
			fake = new FakeForge();
			fake.addPullRequest({ repo: "acme/app", number: 7, title: "Add a parser", headSha: "abc1234" });
			fake.setFile("acme/app", "main", "README.md", "hello");
			adapter = await make(fake);
		});
		afterEach(async () => {
			await adapter.close();
			await fake.dispose();
		});

		/** Run `body` with the Forge of the Instance over the External System. */
		const withForge = <A>(body: (forge: ForgeApi) => Promise<A>, wrap: (forge: ForgeApi) => ForgeApi = (f) => f) =>
			Effect.runPromise(
				Effect.gen(function* () {
					const forge = yield* forgeOf(INSTANCE, local);
					return yield* Effect.promise(() => body(forge));
				}).pipe(Effect.provide(Layer.mergeAll(adapter.layer(wrap), RuntimeContext.phantom))) as Effect.Effect<A>,
			);

		it("reads a pull request and files, and answers undefined for a file that does not exist", async () => {
			const read = await withForge(async (forge) => ({
				pr: await forge.getPullRequest(PR),
				readme: await forge.readFile(REPO, "README.md", "main"),
				missing: await forge.readFile(REPO, "MISSING.md", "main"),
				withHead: await forge.listOpenPullRequestsWithHead(REPO, "abc1234"),
			}));
			expect(read.pr).toMatchObject({ number: 7, title: "Add a parser", headSha: "abc1234", open: true });
			expect(read.readme).toBe("hello");
			expect(read.missing).toBeUndefined();
			expect(read.withHead).toEqual([7]);
		});

		it("creates, finds and updates a Check, and writes and edits a comment with a reaction", async () => {
			const done = await withForge(async (forge) => {
				const created = await forge.createCheck(REPO, { name: "Open Ship", headSha: "abc1234", externalId: "acme/app#7/review/abc1234", status: "in_progress" });
				const found = await forge.findCheck(REPO, "abc1234", "acme/app#7/review/abc1234");
				const none = await forge.findCheck(REPO, "abc1234", "other");
				const updated = await forge.updateCheck(REPO, created.id, { status: "completed", conclusion: "success", output: { title: "Done", summary: "No Findings" } });
				const comment = await forge.postComment(PR, "first");
				await forge.editComment(REPO, comment.id, "second");
				await forge.addReaction(REPO, comment.id, "eyes");
				await forge.addLabel(PR, "open-ship");
				return { created, found, none, updated, comments: await forge.listComments(PR) };
			});
			expect(done.found?.id).toBe(done.created.id);
			expect(done.none).toBeUndefined();
			expect(done.updated).toMatchObject({ status: "completed", conclusion: "success", output: { title: "Done", summary: "No Findings" } });
			expect(done.comments.map((c) => c.body)).toEqual(["second"]);
			expect(fake.checks("acme/app")).toHaveLength(1);
			expect(fake.labels("acme/app", 7)).toEqual(["open-ship"]);
		});

		it("gives a ForgeAccessError back as the engines read it, and keeps the status of other errors", async () => {
			const access = await withForge(
				(forge) => forge.getDefaultBranch(REPO).catch((error: unknown) => error),
				(forge) => failing(forge, new ForgeAccessError("The GitHub token broker refused a token", "401 Unknown Instance token")),
			);
			expect(access).toBeInstanceOf(ForgeAccessError);
			expect((access as ForgeAccessError).message).toBe("The GitHub token broker refused a token: 401 Unknown Instance token");
			expect((access as ForgeAccessError).detail).toBe("401 Unknown Instance token");
			const outage = await withForge(
				(forge) => forge.getDefaultBranch(REPO).catch((error: unknown) => error),
				(forge) => failing(forge, Object.assign(new Error("Service Unavailable"), { status: 503 })),
			);
			expect(outage).toBeInstanceOf(Error);
			expect((outage as Error).message).toBe("Service Unavailable");
			expect(isTransientError(outage)).toBe(true);
		});

		it("calls the Forge of the Instance that each op names", async () => {
			await withForge((forge) => forge.getDefaultBranch(REPO));
			if (name.startsWith("the GitHub adapter")) expect(adapter.instances).toEqual([INSTANCE]);
		});
	});
}

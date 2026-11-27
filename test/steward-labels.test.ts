// Steward labels, the opt-out marker and the Command aliases (spec: ship-parity, gaps G11 to G13).
import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const DAY = 24 * 60 * 60 * 1000;
const WATCHED = "open-ship-steward";
const WORKING = "open-ship-steward-working";
const BOT = { author: "open-ship[bot]", authorType: "Bot" } as const;

function gitPullRequest(instance: TestInstance, number: number, extra: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
	return instance.forge.addGitPullRequest(
		{ repo: "acme/app", number, ...extra },
		{ base: { "src/sum.ts": BASE_SUM, "README.md": "# app\n" }, head: { "src/sum.ts": BROKEN_SUM } },
	);
}

function commentsMatching(instance: TestInstance, pr: FakePullRequest, pattern: RegExp): number {
	return instance.forge.comments(pr.repo, pr.number).filter((c) => pattern.test(c.body)).length;
}

async function waiting(instance: TestInstance, pr: FakePullRequest, count = 1): Promise<void> {
	await instance.forge.waitFor(() => commentsMatching(instance, pr, /waits for/i) >= count);
	await pause(200);
}

function labels(instance: TestInstance, pr: FakePullRequest): readonly string[] {
	return instance.forge.labels(pr.repo, pr.number);
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("The Steward labels", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("adds `open-ship-steward` when `@open-ship steward` starts a session", async () => {
		instance = await TestInstance.start();
		const pr = await gitPullRequest(instance, 201);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);
		expect(labels(instance, pr)).toEqual([WATCHED]);
	});
});
describe("The Steward labels after a session ends", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const ends = [
		{ name: "`@open-ship stop`", end: (i: TestInstance, pr: FakePullRequest) => i.sendComment(pr, "@open-ship stop"), says: /ended the session/ },
		{ name: "the pull request closing", end: (i: TestInstance, pr: FakePullRequest) => i.sendPullRequest("closed", i.forge.close(pr)), says: undefined },
		{
			name: "a person removing the label",
			end: async (i: TestInstance, pr: FakePullRequest) => {
				await i.forge.removeLabel({ repo: { owner: "acme", name: "app" }, number: pr.number }, WATCHED);
				return i.sendLabel("unlabeled", pr, WATCHED);
			},
			says: /label was removed/,
		},
	];

	for (const c of ends) {
		it(`are both gone at ${c.name}`, async () => {
			instance = await TestInstance.start();
			const pr = await gitPullRequest(instance, 211);
			await instance.sendComment(pr, "@open-ship steward");
			await waiting(instance, pr);
			expect(labels(instance, pr)).toEqual([WATCHED]);

			await c.end(instance, pr);
			if (c.says) await instance.forge.waitFor(() => commentsMatching(instance!, pr, c.says!) === 1);
			await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
			expect(labels(instance, pr)).toEqual([]);
		});
	}

	it("are both gone after 7 days with no activity", async () => {
		instance = await TestInstance.start();
		const pr = await gitPullRequest(instance, 212);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		instance.clock.advance(7 * DAY + 60_000);
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /after 7 days with no activity/) === 1);
		await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
	});

	it("are both gone when the Spend limit stops a round", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" }, spend_limits: { steward_per_pull_request: 0.000001 } });
		instance.steward.prices = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
		const pr = await gitPullRequest(instance, 213);
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		for (let i = 0; i < 5; i++) instance.steward.replyWithToolCall("read", { path: "src/sum.ts" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Read the file five times." });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /Spend limit/) === 1);
		await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
	});

	it("are both gone when a round fails with an error", async () => {
		instance = await TestInstance.start();
		const pr = await gitPullRequest(instance, 214);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		// The round creates its Sandbox, then fails to read the project instructions from the base branch.
		instance.forge.failReads("AGENTS.md", "Forge answered 502 Bad Gateway");
		await instance.sendComment(pr, "@open-ship add a CHANGELOG.md entry for this fix");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /502 Bad Gateway/) === 1);
		await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
	});
});

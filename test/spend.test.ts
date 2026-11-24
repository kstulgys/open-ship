import { afterEach, describe, expect, it } from "vitest";
import type { Usage } from "@earendil-works/pi-ai";
import { reviewRunName } from "../src/review/review.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";

const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };

/** Map the lens role to the scripted model behind a Subscription sign-in. */
function lensOnSubscription(c: ConfigObject): void {
	c.credentials.sub = { type: "subscription", provider: "scripted-sub" };
	c.model_roles.lens = { provider: "scripted-sub", model: "scripted", credential: "sub" };
}

const PRICES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/** The Spend that a list of model replies reported: the sum of their tokens and costs. */
function reported(usages: readonly Usage[]) {
	const sum = (pick: (u: Usage) => number) => usages.reduce((total, u) => total + pick(u), 0);
	return {
		input: sum((u) => u.input),
		output: sum((u) => u.output),
		cacheRead: sum((u) => u.cacheRead),
		cacheWrite: sum((u) => u.cacheWrite),
		totalTokens: sum((u) => u.totalTokens),
		cost: sum((u) => u.cost.total),
	};
}

function runOf(pr: FakePullRequest): string {
	const [owner, name] = pr.repo.split("/") as [string, string];
	return reviewRunName({ owner, name }, pr.number, pr.headSha);
}

describe("Spend ledger", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("records the tokens and the cost that the model reports against the Run, Agent, Repo and month", async () => {
		instance = await TestInstance.start();
		instance.now = new Date("2026-11-20T10:00:00Z");
		instance.lens.prices = PRICES;
		instance.verifier.prices = PRICES;
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 1 });
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		const usages = [...instance.lens.usages, ...instance.verifier.usages];
		expect(instance.verifier.usages).toHaveLength(1);
		const expected = reported(usages);
		expect(expected.totalTokens).toBeGreaterThan(0);
		expect(expected.cost).toBeGreaterThan(0);

		const run = instance.spend.run(runOf(pr));
		expect(run).toEqual({ ...expected, cost: expect.closeTo(expected.cost, 12) });
		const month = instance.spend.total({ month: "2026-11", repo: "acme/app", agent: "review" });
		expect(month).toEqual(run);
		expect(instance.spend.total({ month: "2026-11", repo: "acme/app", agent: "steward" }).totalTokens).toBe(0);
	});

	it("records tokens and no cost estimate for a Run on a Subscription sign-in", async () => {
		instance = await TestInstance.start({ boot: false, config: lensOnSubscription, env: SIGN_IN_KEY });
		await instance.login("scripted-sub");
		await instance.boot();
		// The model catalog has a price, but a subscription does not bill per token.
		instance.subscription.prices = PRICES;
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 2 });
		instance.subscription.replyWithFindings([]);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		const expected = reported(instance.subscription.usages);
		expect(expected.cost).toBeGreaterThan(0);
		expect(instance.spend.run(runOf(pr))).toEqual({ ...expected, cost: null });
	});
});

/** Prices high enough that one Review costs more than a few cents. */
const HIGH_PRICES = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 };

describe("Spend limits", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("starts no Review when the Repo Review Spend limit for the month is reached, and says why on the pull request", async () => {
		instance = await TestInstance.start();
		instance.now = new Date("2026-11-20T10:00:00Z");
		instance.lens.prices = HIGH_PRICES;
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" }, spend_limits: { review: 0.1 } });
		const first = instance.forge.addPullRequest({ repo: "acme/app", number: 3 });
		await instance.sendPullRequest("opened", first);
		await instance.reviewCompleted(first);
		expect(instance.spend.run(runOf(first)).cost).toBeGreaterThan(0.1);

		const second = instance.forge.addPullRequest({ repo: "acme/app", number: 4 });
		const lensCalls = instance.lens.calls;
		await instance.sendPullRequest("opened", second);
		await instance.forge.waitFor((f) => f.comments("acme/app", 4).length > 0);

		expect(instance.lens.calls).toBe(lensCalls);
		expect(instance.forge.checks("acme/app").filter((c) => c.headSha === second.headSha)).toEqual([]);
		const [comment] = instance.forge.comments("acme/app", 4);
		expect(comment!.body).toContain("did not start a Review");
		expect(comment!.body).toContain("Review Spend limit of this Repo for November 2026 is reached");
		expect(comment!.body).toContain("`spend_limits.review`");
	});

	it("stops every Agent when the Instance Spend limit is reached", async () => {
		instance = await TestInstance.start({ config: (c) => (c.spend_limit = 0.1) });
		instance.now = new Date("2026-11-20T10:00:00Z");
		instance.lens.prices = HIGH_PRICES;
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" }, steward: { mode: "manual" } });
		const first = instance.forge.addPullRequest({ repo: "acme/app", number: 5 });
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);

		// The Lens spends past the limit, so the Review stops before its verify step.
		await instance.sendPullRequest("opened", first);
		await instance.reviewCompleted(first);

		expect(instance.verifier.calls).toBe(0);
		expect(instance.forge.reviews("acme/app", 5)).toEqual([]);
		expect(instance.forge.checks("acme/app")).toMatchObject([
			{ headSha: first.headSha, status: "completed", conclusion: "neutral", output: { title: "Stopped: Spend limit reached" } },
		]);
		const [stopped] = instance.forge.comments("acme/app", 5);
		expect(stopped!.body).toContain("stopped this Review");
		expect(stopped!.body).toContain("Instance Spend limit for November 2026 is reached");
		expect(stopped!.body).toContain("`spend_limit`");

		// No other Agent starts on any pull request.
		const second = instance.forge.addPullRequest({ repo: "acme/app", number: 6 });
		await instance.sendPullRequest("opened", second);
		await instance.sendComment(second, "@open-ship steward");
		await instance.forge.waitFor((f) => f.comments("acme/app", 6).length >= 2);

		expect(instance.steward.calls).toBe(0);
		expect(instance.forge.checks("acme/app").filter((c) => c.headSha === second.headSha)).toEqual([]);
		const bodies = instance.forge.comments("acme/app", 6).map((c) => c.body);
		expect(bodies).toEqual([
			expect.stringContaining("did not start a Review: the Instance Spend limit"),
			expect.stringContaining("did not start the Steward: the Instance Spend limit"),
		]);
	});

	it("starts each calendar month (UTC) with no Spend", async () => {
		instance = await TestInstance.start({ config: (c) => (c.spend_limit = 0.1) });
		instance.now = new Date("2026-11-30T23:59:00Z");
		instance.lens.prices = HIGH_PRICES;
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" }, spend_limits: { review: 0.1 } });
		const november = instance.forge.addPullRequest({ repo: "acme/app", number: 7 });
		await instance.sendPullRequest("opened", november);
		await instance.reviewCompleted(november);
		expect(instance.spend.total({ month: "2026-11" }).cost).toBeGreaterThan(0.1);

		instance.now = new Date("2026-12-01T00:00:00Z");
		const december = instance.forge.addPullRequest({ repo: "acme/app", number: 8 });
		await instance.sendPullRequest("opened", december);
		await instance.reviewCompleted(december);

		expect(instance.forge.comments("acme/app", 8)).toEqual([]);
		expect(instance.forge.reviews("acme/app", 8)).toHaveLength(1);
		expect(instance.spend.total({ month: "2026-12" })).toEqual(instance.spend.run(runOf(december)));
	});

	it("starts no Steward session when the Steward Spend limit of the pull request is reached", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" }, spend_limits: { steward_per_pull_request: 0 } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 9 });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.comments("acme/app", 9).length > 0);

		expect(instance.steward.calls).toBe(0);
		const [comment] = instance.forge.comments("acme/app", 9);
		expect(comment!.body).toContain("did not start the Steward: the Steward Spend limit of this pull request is reached");
		expect(comment!.body).toContain("`spend_limits.steward_per_pull_request`");
	});
});

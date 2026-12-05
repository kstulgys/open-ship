import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type Usage } from "@earendil-works/pi-ai";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { OpenAICompatibleServer } from "./harness/openai-compatible-server.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";
import { DASHBOARD_ENV, signIn, withDashboard } from "./harness/dashboard.ts";
import type { SpendRow } from "../src/spend/spend-book.ts";
import { findingsMessage } from "./harness/scripted-models.ts";


const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };

/** Map the lens role to the scripted model behind a Subscription sign-in. */
function lensOnSubscription(c: ConfigObject): void {
	c.credentials.sub = { type: "subscription", provider: "scripted-sub" };
	c.model_roles.lens = { provider: "scripted-sub", model: "scripted", credential: "sub" };
}

const PRICES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/** A pull request on a real git repository, with a failing check: a Steward session starts a round at once. */
async function stewardPullRequest(instance: TestInstance, number: number): Promise<FakePullRequest> {
	const pr = await instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": "export const sum = 0;\n" }, head: { "src/sum.ts": "export const sum = 1;\n" } },
	);
	instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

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

		const run = instance.spend.run(instance.reviewRunName(pr));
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
		expect(instance.spend.run(instance.reviewRunName(pr))).toEqual({ ...expected, cost: null });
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
		expect(instance.spend.run(instance.reviewRunName(first)).cost).toBeGreaterThan(0.1);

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
		// The Lens spends past both limits, so the Review stops before its verify step. A stopped Review is not a
		// completed Review, so it gives no expected cost of one Review that could skip the December Review.
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await instance.sendPullRequest("opened", november);
		await instance.reviewCompleted(november);
		expect(instance.spend.total({ month: "2026-11" }).cost).toBeGreaterThan(0.1);

		instance.now = new Date("2026-12-01T00:00:00Z");
		const december = instance.forge.addPullRequest({ repo: "acme/app", number: 8 });
		await instance.sendPullRequest("opened", december);
		await instance.reviewCompleted(december);

		expect(instance.forge.comments("acme/app", 8)).toEqual([]);
		expect(instance.forge.reviews("acme/app", 8)).toHaveLength(1);
		expect(instance.spend.total({ month: "2026-12" })).toEqual(instance.spend.run(instance.reviewRunName(december)));
	});

	it("keeps the Spend of each month out of the Instance aggregate, and the Spend limit of the month still holds", async () => {
		instance = await TestInstance.start({ config: (c) => (c.spend_limit = 0.1) });
		instance.now = new Date("2026-11-20T10:00:00Z");
		instance.lens.prices = HIGH_PRICES;
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const first = instance.forge.addPullRequest({ repo: "acme/app", number: 12 });
		await instance.sendPullRequest("opened", first);
		await instance.reviewCompleted(first);
		expect(instance.spend.total({ month: "2026-11" }).cost).toBeGreaterThan(0.1);

		// One busy month of Spend takes megabytes: the Instance aggregate keeps no Spend row, so it stays small.
		const state = (await instance.instanceState()) as { spend?: Record<string, unknown> };
		expect(Object.keys(state.spend ?? {})).toEqual([]);
		const second = instance.forge.addPullRequest({ repo: "acme/app", number: 13 });
		await instance.sendPullRequest("opened", second);
		await instance.forge.waitFor((f) => f.comments("acme/app", 13).length > 0);

		const [comment] = instance.forge.comments("acme/app", 13);
		expect(comment!.body).toContain("did not start a Review: the Instance Spend limit for November 2026 is reached");
	});

	it("counts the Steward Spend of a pull request from earlier months in its Spend limit", async () => {
		instance = await TestInstance.start();
		instance.now = new Date("2026-11-30T20:00:00Z");
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" }, spend_limits: { steward_per_pull_request: 0.000001 } });
		instance.steward.prices = PRICES;
		const pr = await stewardPullRequest(instance, 14);
		instance.steward.replyWithToolCall("read", { path: "src/sum.ts" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Read the file." });
		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.comments("acme/app", 14).some((c) => c.body.includes("Spend limit")));
		// The session ends at the stop: the Command of December starts a new session, with a new Spend check.
		await instance.settle();
		const calls = instance.steward.calls;

		instance.now = new Date("2026-12-01T09:00:00Z");
		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.comments("acme/app", 14).some((c) => c.body.includes("did not start the Steward")));

		expect(instance.steward.calls).toBe(calls);
		const refused = instance.forge.comments("acme/app", 14).find((c) => c.body.includes("did not start the Steward"));
		expect(refused!.body).toContain("the Steward Spend limit of this pull request is reached");
	});

	it("keeps the Spend of every month, also more than a year back", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const reviewIn = async (now: string, number: number) => {
			instance!.now = new Date(now);
			const pr = instance!.forge.addPullRequest({ repo: "acme/app", number });
			await instance!.sendPullRequest("opened", pr);
			await instance!.reviewCompleted(pr);
		};
		await reviewIn("2025-10-15T12:00:00Z", 7);
		await reviewIn("2025-11-15T12:00:00Z", 8);
		expect(instance.spend.total({ month: "2025-10" }).totalTokens).toBeGreaterThan(0);

		await reviewIn("2026-11-15T12:00:00Z", 9);

		expect(instance.spend.total({ month: "2025-10" }).totalTokens).toBeGreaterThan(0);
		expect(instance.spend.total({ month: "2025-11" }).totalTokens).toBeGreaterThan(0);
		expect(instance.spend.total({ month: "2026-11" }).totalTokens).toBeGreaterThan(0);
	});

	it("stops a Steward round before its next model call when its model calls pass the limit of the pull request", async () => {
		instance = await TestInstance.start();
		// Less than one model call costs: the session starts, and its first model call passes the limit.
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" }, spend_limits: { steward_per_pull_request: 0.000001 } });
		instance.steward.prices = PRICES;
		const pr = await stewardPullRequest(instance, 10);
		for (let i = 0; i < 5; i++) instance.steward.replyWithToolCall("read", { path: "src/sum.ts" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Read the file five times." });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.comments("acme/app", 10).some((c) => c.body.includes("Spend limit")));

		expect(instance.steward.calls).toBe(1);
		const stopped = instance.forge.comments("acme/app", 10).find((c) => c.body.includes("Spend limit"));
		expect(stopped!.body).toContain("the Steward Spend limit of this pull request is reached");
		expect(instance.spend.total({ agent: "steward" })).toMatchObject({ totalTokens: reported(instance.steward.usages).totalTokens });
	});

	it("shows the Spend of a running Steward round in the ledger before the round ends", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		instance.steward.prices = PRICES;
		const pr = await stewardPullRequest(instance, 11);
		instance.steward.replyWithToolCall("read", { path: "src/sum.ts" });
		let during: ReturnType<TestInstance["spend"]["total"]> | undefined;
		instance.steward.reply(() => {
			during = instance!.spend.total({ agent: "steward" });
			return fauxAssistantMessage([fauxToolCall("finish_steward", { summary: "Read the file." })], { stopReason: "toolUse" });
		});

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => instance!.steward.pending === 0 && during !== undefined);

		const first = reported(instance.steward.usages.slice(0, 1));
		expect(first.totalTokens).toBeGreaterThan(0);
		expect(during!.totalTokens).toBe(first.totalTokens);
		expect(first.cost).toBeGreaterThan(0);
		expect(during!.cost).toBeCloseTo(first.cost, 10);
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

/** The Spend row of the Lens of the Review Run `run` on pull request `number`, in December 2026. */
function lensRow(run: string, number: number, cost: number): SpendRow {
	return {
		key: `${run}/lens/general`,
		provider: "scripted-lens",
		model: "scripted",
		run,
		agent: "review",
		repo: "acme/app",
		pullRequest: number,
		month: "2026-12",
		input: 1000,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1000,
		cost,
		payer: null,
	};
}

describe("Spend that release 0.4.0 left in the Instance aggregate", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("counts each Spend row and each Review once in the Spend limits, the dashboard and the expected cost of one Review", async () => {
		instance = await TestInstance.start({
			config: (c) => {
				withDashboard(c);
				c.spend_limit = 0.75;
			},
			env: DASHBOARD_ENV,
		});
		instance.now = new Date("2026-12-10T10:00:00Z");
		instance.forge.addOrgMember("acme", "alice");
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual", level: "quick" } });
		// A Review of release 0.4.0, and a 0.3 Review that the import of release 0.4.0 wrote with the prefix `0.3/`.
		const ran = `acme/app#20/review/${"b".repeat(40)}`;
		const imported = `0.3/acme/app#21/review/${"c".repeat(40)}`;
		await instance.seedSpend({
			instance: {
				spend: [lensRow(ran, 20, 0.4), lensRow(imported, 21, 0.3)],
				reviews: [ran, imported].map((run) => ({ run, repo: "acme/app", level: "quick" })),
			},
			// An import of 0.3 data that ran again also wrote the 0.3 Review into the Spend month aggregate.
			months: { "2026-12": { reviews: [{ run: imported, repo: "acme/app", level: "quick" }] } },
		});
		await instance.restart();

		const { browser } = await signIn(instance, "alice");
		const december = await browser.json("/spend?month=2026-12");
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 22 });
		await instance.sendComment(pr, "@open-ship review", { author: "bob" });
		await instance.forge.waitFor((f) => f.comments("acme/app", 22).some((c) => c.body.includes("did not start a Review")));

		expect(december.total.cost).toBeCloseTo(0.7, 10);
		expect(december.total.totalTokens).toBe(2000);
		const notice = instance.forge.comments("acme/app", 22).find((c) => c.body.includes("did not start a Review"));
		expect(notice!.body).toContain(
			"the Instance Spend limit for December 2026 has $0.05 left, below the expected cost of one Review ($0.35, the mean cost of the last 2 Quick Reviews in this Repo)",
		);
		expect(instance.lens.calls).toBe(0);
	});
});

describe("The expected cost of one Review on a new node", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/**
	 * The Repo of the sentinel Review of `settle`, which waits until each Review Run ends, so that no step of it runs
	 * again after the restart. Its Review and its Spend are not in `acme/app`.
	 */
	const SIDE_REPO = "acme/side";

	/** Open pull request `number` at `now`, and wait for its Review. */
	async function reviewAt(t: TestInstance, now: string, number: number): Promise<void> {
		t.now = new Date(now);
		const pr = t.forge.addPullRequest({ repo: "acme/app", number });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
	}

	it("reads the Reviews of earlier months until it has the Reviews it needs", async () => {
		instance = await TestInstance.start({ config: (c) => c.repos.push(SIDE_REPO) });
		instance.lens.prices = HIGH_PRICES;
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once", level: "quick" } });
		await reviewAt(instance, "2026-09-15T12:00:00Z", 40);
		await reviewAt(instance, "2026-09-16T12:00:00Z", 41);
		await reviewAt(instance, "2026-10-15T12:00:00Z", 42);
		await instance.settle(SIDE_REPO);
		// A new node in December has read no month of Spend: no Review of this month or the month before.
		await instance.restart({ readSpend: false });
		instance.now = new Date("2026-12-10T10:00:00Z");
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once", level: "quick" }, spend_limits: { review: 0.01 } });

		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 43 });
		const lensCalls = instance.lens.calls;
		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(instance.lens.calls).toBe(lensCalls);
		const [comment] = instance.forge.comments("acme/app", 43);
		expect(comment!.body).toContain("the mean cost of the last 3 Quick Reviews in this Repo");
	});

	it("counts a Review that ended in a month with no other Spend, after a restart", async () => {
		instance = await TestInstance.start({ config: (c) => c.repos.push(SIDE_REPO) });
		const t = instance;
		t.lens.prices = HIGH_PRICES;
		t.forge.setRepoConfig("acme/app", { review: { trigger: "once", level: "quick" } });
		// The Lens spends in August. Its last call and the end of the Review come in September.
		t.now = new Date("2026-08-31T23:59:00Z");
		t.lens.replyWithToolCall("read", { path: "src/sum.ts" });
		t.lens.reply(() => {
			t.now = new Date("2026-09-01T00:01:00Z");
			return findingsMessage([]);
		});
		const first = t.forge.addPullRequest({ repo: "acme/app", number: 44 });
		await t.sendPullRequest("opened", first);
		await t.reviewCompleted(first);
		expect(t.lens.calls).toBe(2);
		expect(t.spend.total({ month: "2026-08" }).totalTokens).toBeGreaterThan(0);
		expect(t.spend.total({ month: "2026-09" }).totalTokens).toBe(0);
		t.now = new Date("2026-11-20T10:00:00Z");
		await t.settle(SIDE_REPO);
		await t.restart();
		t.forge.setRepoConfig("acme/app", { review: { trigger: "once", level: "quick" }, spend_limits: { review: 0.01 } });

		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 45 });
		const lensCalls = t.lens.calls;
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(t.lens.calls).toBe(lensCalls);
		const [comment] = t.forge.comments("acme/app", 45);
		expect(comment!.body).toContain("the mean cost of the last 1 Quick Reviews in this Repo");
	});
});

describe("Spend of a Run on a custom provider", () => {
	let instance: TestInstance | undefined;
	let modelServer: OpenAICompatibleServer | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		await modelServer?.close();
		modelServer = undefined;
	});

	it("takes the prices of the built-in provider that prices_from names when the response has no cost", async () => {
		modelServer = new OpenAICompatibleServer();
		const baseUrl = await modelServer.start();
		instance = await TestInstance.start({
			config: (c) => {
				c.credentials.router = { type: "api_key", env: "ROUTER_KEY" };
				// An OpenAI-compatible router that passes OpenRouter's models through and reports no cost.
				c.providers = { router: { base_url: baseUrl, api: "openai-completions", prices_from: "openrouter" } };
				c.model_roles.lens = { provider: "router", model: "anthropic/claude-sonnet-5.5", credential: "router" };
				c.review = { level: "quick" };
			},
			env: { ROUTER_KEY: "router-secret" },
		});
		modelServer.replyWithToolCall("submit_findings", { findings: [] });
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 31 });

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		// The server reports 100 input and 20 output tokens. OpenRouter prices anthropic/claude-sonnet-5.5 at $2 and $10
		// for each million: 100 x 2 / 1e6 + 20 x 10 / 1e6 = $0.0004.
		expect(modelServer.requests).toHaveLength(1);
		expect(instance.spend.run(instance.reviewRunName(pr))).toMatchObject({ totalTokens: 120, cost: expect.closeTo(0.0004, 10) });
	});
});

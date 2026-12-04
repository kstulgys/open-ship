import { readFile, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { RUNTIMES, type Runtime, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const REPO = "acme/app";
const SKIPPED = "Skipped: Spend left is below the cost of one Review";
/** Prices high enough that one Review costs more than a few cents. */
const HIGH_PRICES = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 };

let instance: TestInstance | undefined;
afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

async function start(config?: Parameters<typeof TestInstance.start>[0]): Promise<TestInstance> {
	instance = await startOn(config);
	instance.now = new Date("2026-11-20T10:00:00Z");
	instance.lens.prices = HIGH_PRICES;
	return instance;
}

/** Open `count` pull requests from `first` on, and wait for the automatic Review of each. Return the mean cost of one. */
async function earlierReviews(t: TestInstance, count: number, first = 100): Promise<number> {
	const before = t.spend.total({ repo: REPO, agent: "review" }).cost ?? 0;
	for (let n = first; n < first + count; n++) {
		const pr = t.forge.addPullRequest({ repo: REPO, number: n, headSha: `e${n}`.padEnd(40, "e") });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
	}
	const spent = (t.spend.total({ repo: REPO, agent: "review" }).cost ?? 0) - before;
	expect(spent).toBeGreaterThan(0);
	return spent / count;
}

/** Stop the Instance, set `spend_limit` in its Instance config, and boot it again on the same storage. */
async function setInstanceSpendLimit(t: TestInstance, limit: number): Promise<void> {
	await t.stop();
	const config = parse(await readFile(t.configPath, "utf8")) as Record<string, unknown>;
	config.spend_limit = limit;
	await writeFile(t.configPath, stringify(config));
	await t.boot();
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Review pull request #1 and earlier ones, then leave half the expected cost of one Review under the Repo Review limit. */
async function nearTheLimit(trigger: string): Promise<{ t: TestInstance; pr: FakePullRequest }> {
	const t = await start();
	t.forge.setRepoConfig(REPO, { review: { trigger } });
	const mean = await earlierReviews(t, 10);
	const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
	await t.sendPullRequest("opened", pr, { deliveryId: "pr-1-opened" });
	await t.reviewCompleted(pr);
	const spent = t.spend.total({ month: "2026-11", repo: REPO, agent: "review" }).cost ?? 0;
	t.forge.setRepoConfig(REPO, { review: { trigger }, spend_limits: { review: spent + mean / 2 } });
	return { t, pr };
}

function reviewChecks(t: TestInstance, pr: FakePullRequest) {
	return t.forge.checks(REPO).filter((c) => c.headSha === pr.headSha && c.name === "Open Ship Review");
}

describe.each(RUNTIMES)("A Review that the Spend left cannot pay for (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("does not start when the Spend left under the Repo Review limit is below the expected cost of one Review", async () => {
		const t = await start();
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const mean = await earlierReviews(t, 10);
		const spent = t.spend.total({ month: "2026-11", repo: REPO, agent: "review" }).cost ?? 0;
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" }, spend_limits: { review: spent + mean / 2 } });

		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		const lensCalls = t.lens.calls;
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(t.lens.calls).toBe(lensCalls);
		expect(reviewChecks(t, pr)).toMatchObject([{ status: "completed", conclusion: "neutral", output: { title: SKIPPED } }]);
		const comments = t.forge.comments(REPO, 1);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toContain("did not start a Review");
		expect(comments[0]!.body).toContain("Review Spend limit of this Repo for November 2026");
		expect(comments[0]!.body).toContain("below the expected cost of one Review");
		expect(comments[0]!.body).toContain("`spend_limits.review`");

		// Asking again on the same head commit skips again and posts no second comment.
		await t.sendComment(pr, "@open-ship review");
		await t.settle();
		expect(t.lens.calls).toBe(lensCalls);
		expect(t.forge.comments(REPO, 1)).toHaveLength(1);
	});

	it("starts when the Spend left under the limit pays for one Review", async () => {
		const t = await start();
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const mean = await earlierReviews(t, 2);
		const spent = t.spend.total({ month: "2026-11", repo: REPO, agent: "review" }).cost ?? 0;
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" }, spend_limits: { review: spent + mean * 1.5 } });

		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		const lensCalls = t.lens.calls;
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(t.lens.calls).toBe(lensCalls + 1);
		expect(reviewChecks(t, pr)).toMatchObject([{ status: "completed", output: { title: "No findings" } }]);
		expect(t.forge.comments(REPO, 1)).toEqual([]);
	});

	// The in-memory hosts keep nothing across a restart, and this case boots the Instance again with a new Spend limit.
	it.skipIf(runtime === "alchemy")("does not start when the Spend left under the Instance Spend limit is below the expected cost of one Review", async () => {
		const t = await start({ config: (c) => (c.spend_limit = 1000) });
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const mean = await earlierReviews(t, 10);
		await setInstanceSpendLimit(t, (t.spend.total({ month: "2026-11" }).cost ?? 0) + mean / 2);

		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		const lensCalls = t.lens.calls;
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		expect(t.lens.calls).toBe(lensCalls);
		expect(reviewChecks(t, pr)).toMatchObject([{ status: "completed", conclusion: "neutral", output: { title: SKIPPED } }]);
		const comments = t.forge.comments(REPO, 1);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toContain("did not start a Review: the Instance Spend limit for November 2026");
		expect(comments[0]!.body).toContain("below the expected cost of one Review");
		expect(comments[0]!.body).toContain("`spend_limit`");
	});

	it("starts as today in a Repo with no earlier Review at that Review level", async () => {
		const t = await start();
		// No earlier Review at all: a little Spend left is enough.
		t.forge.setRepoConfig(REPO, { review: { trigger: "once", level: "quick" }, spend_limits: { review: 0.01 } });
		const first = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", first);
		await t.reviewCompleted(first);
		expect(reviewChecks(t, first)).toMatchObject([{ output: { title: "No findings" } }]);
		const quick = t.spend.total({ repo: REPO, agent: "review" }).cost ?? 0;
		expect(quick).toBeGreaterThan(0.01);

		// Earlier Quick Reviews give no estimate for a Standard Review.
		t.forge.setRepoConfig(REPO, { review: { trigger: "once", level: "standard" }, spend_limits: { review: quick + 0.01 } });
		const second = t.forge.addPullRequest({ repo: REPO, number: 2 });
		const lensCalls = t.lens.calls;
		await t.sendPullRequest("opened", second);
		await t.reviewCompleted(second);

		expect(t.lens.calls).toBe(lensCalls + 3);
		expect(reviewChecks(t, second)).toMatchObject([{ output: { title: "No findings" } }]);
		expect(t.forge.comments(REPO, 2)).toEqual([]);
	});
});

describe.each(RUNTIMES)("The expected-cost skip comes after the checks that start nothing (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("posts no Skipped Check and no comment for a duplicate webhook or a pull request event whose Review already ran", async () => {
		const { t, pr } = await nearTheLimit("once");

		await t.sendPullRequest("opened", pr, { deliveryId: "pr-1-opened" });
		await t.sendPullRequest("reopened", pr);
		await t.settle();

		expect(reviewChecks(t, pr).map((c) => c.output?.title)).toEqual(["No findings"]);
		expect(t.forge.comments(REPO, 1)).toEqual([]);
	});

	it("posts no Skipped Check and no comment for a review Command while the Review runs", async () => {
		const t = await start();
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const mean = await earlierReviews(t, 10);
		const spent = t.spend.total({ month: "2026-11", repo: REPO, agent: "review" }).cost ?? 0;
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		const held = t.lens.hold();
		await t.sendPullRequest("opened", pr);
		await held.reached;
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" }, spend_limits: { review: spent + mean / 2 } });

		await t.sendComment(pr, "@open-ship review");
		await pause(200);
		held.release([]);
		await t.reviewCompleted(pr);

		expect(reviewChecks(t, pr).map((c) => c.output?.title)).toEqual(["No findings"]);
		expect(t.forge.comments(REPO, 1).filter((c) => !c.body.startsWith("@open-ship"))).toEqual([]);
	});

	it("reuses the earlier Review of an unchanged diff, with no Skipped Check and no comment", async () => {
		const { t, pr } = await nearTheLimit("every-push");
		const lensCalls = t.lens.calls;

		const pushed = t.forge.push(pr, { headSha: "rebased1".padEnd(40, "0"), diff: pr.diff });
		await t.sendPullRequest("synchronize", pushed);
		await t.reviewCompleted(pushed);

		expect(reviewChecks(t, pushed).map((c) => c.output?.title)).toEqual([`Same diff as ${pr.headSha.slice(0, 7)}: earlier Review reused`]);
		expect(t.forge.comments(REPO, 1)).toEqual([]);
		expect(t.lens.calls).toBe(lensCalls);
	});
});

describe.each(RUNTIMES)("A re-run of the Skipped Check (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("starts a normal Review that completes the Review Check of the head commit", async () => {
		const t = await start();
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const mean = await earlierReviews(t, 10);
		const spent = t.spend.total({ month: "2026-11", repo: REPO, agent: "review" }).cost ?? 0;
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" }, spend_limits: { review: spent + mean / 2 } });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		const [skipped] = reviewChecks(t, pr);
		expect(skipped?.output?.title).toBe(SKIPPED);

		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		await t.sendCheckRerun(pr, skipped!);
		const reviewCheck = (f: typeof t.forge) =>
			f.checks(REPO).find((c) => c.externalId === `${REPO}#1/review/${pr.headSha}` && c.status === "completed");
		await t.forge.waitFor((f) => reviewCheck(f) !== undefined);

		expect(reviewCheck(t.forge)?.output?.title).toBe("No findings");
	});

	it("checks the expected cost again, and skips again when the Spend left still cannot pay for a Review", async () => {
		const t = await start();
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" } });
		const mean = await earlierReviews(t, 10);
		const spent = t.spend.total({ month: "2026-11", repo: REPO, agent: "review" }).cost ?? 0;
		t.forge.setRepoConfig(REPO, { review: { trigger: "once" }, spend_limits: { review: spent + mean / 2 } });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		const lensCalls = t.lens.calls;

		await t.sendCheckRerun(pr, reviewChecks(t, pr)[0]!);
		await t.settle();

		expect(t.lens.calls).toBe(lensCalls);
		expect(reviewChecks(t, pr).map((c) => c.output?.title)).toEqual([SKIPPED]);
		expect(t.forge.comments(REPO, 1)).toHaveLength(1);
	});
});

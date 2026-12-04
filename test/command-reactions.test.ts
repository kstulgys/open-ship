import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgeHttpError } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";
import { issueCommentPayload } from "./harness/webhooks.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });

const REPO = "acme/app";
const MAINTAINER = "maintainer";
const MANUAL_REVIEW_AND_STEWARD = { review: { trigger: "manual" }, steward: { mode: "manual" } };

describe.each(RUNTIMES)("Reactions on Commands (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(config: Record<string, unknown> = { review: { trigger: "manual" } }): Promise<TestInstance> {
		const t = (instance = await startOn());
		t.forge.setRepoConfig(REPO, config);
		t.forge.setPermission(REPO, MAINTAINER, "write");
		return t;
	}

	it("puts eyes on `@open-ship review` from a person with write access, and no reaction on it from a person without", async () => {
		const t = await start();
		t.forge.setPermission(REPO, "reader", "read");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		t.lens.replyWithFindings([]);

		const taken = await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await t.reviewCompleted(pr);
		const ignored = await t.sendComment(pr, "@open-ship review", { author: "reader" });
		await t.settle();

		expect(t.forge.reactions(REPO, taken.commentId)).toEqual(["eyes"]);
		expect(t.forge.reactions(REPO, ignored.commentId)).toEqual([]);
	});

	it("puts confused on `@open-ship steward` in a Repo with the Steward off, which gets the comment that says so", async () => {
		const t = await start({ review: { trigger: "manual" }, steward: { mode: "off" } });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 2 });

		const sent = await t.sendComment(pr, "@open-ship steward", { author: MAINTAINER });
		await t.forge.waitFor((f) => f.reactions(REPO, sent.commentId).length > 0);

		expect(t.forge.reactions(REPO, sent.commentId)).toEqual(["confused"]);
		const comments = t.forge.comments(REPO, 2);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toMatch(/Steward is off in this repository/);
	});

	const refusals = [
		{ name: "a fork pull request", pr: { fork: true } },
		{ name: "a pull request that a bot opened", pr: { author: "dependabot[bot]", authorType: "Bot" as const } },
		{ name: "a pull request whose author has no write access", pr: { author: "newcomer" } },
		{ name: "a closed pull request", pr: { open: false } },
	];

	for (const [i, c] of refusals.entries()) {
		it(`puts confused on \`@open-ship steward\` that the Steward refuses for ${c.name}`, async () => {
			const t = await start(MANUAL_REVIEW_AND_STEWARD);
			t.forge.setPermission(REPO, "newcomer", "read");
			const pr = t.forge.addPullRequest({ repo: REPO, number: 10 + i, ...c.pr });

			const sent = await t.sendComment(pr, "@open-ship steward", { author: MAINTAINER });
			await t.forge.waitFor((f) => f.reactions(REPO, sent.commentId).length > 0);

			expect(t.forge.reactions(REPO, sent.commentId)).toEqual(["confused"]);
			expect(t.steward.calls).toBe(0);
		});
	}

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("puts confused on `@open-ship steward` that a Steward Spend limit stops", async () => {
		const t = await start({ ...MANUAL_REVIEW_AND_STEWARD, spend_limits: { steward_per_pull_request: 0 } });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 20 });

		const sent = await t.sendComment(pr, "@open-ship steward", { author: MAINTAINER });
		await t.forge.waitFor((f) => f.reactions(REPO, sent.commentId).length > 0);

		expect(t.forge.reactions(REPO, sent.commentId)).toEqual(["confused"]);
		expect(t.forge.comments(REPO, 20).map((c) => c.body)).toEqual([expect.stringContaining("did not start the Steward")]);
	});

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("puts eyes on `@open-ship steward` when a Steward session runs already", async () => {
		const t = await start(MANUAL_REVIEW_AND_STEWARD);
		const pr = await t.forge.addGitPullRequest(
			{ repo: REPO, number: 21 },
			{ base: { "src/sum.ts": "export const zero = 0;\n" }, head: { "src/sum.ts": "export const zero = 1;\n" } },
		);
		const first = await t.sendComment(pr, "@open-ship steward", { author: MAINTAINER });
		await t.forge.waitFor((f) => f.comments(REPO, 21).some((c) => /waits for/i.test(c.body)));

		const second = await t.sendComment(pr, "@open-ship steward", { author: MAINTAINER });
		await t.forge.waitFor((f) => f.reactions(REPO, second.commentId).length > 0);

		expect(t.forge.reactions(REPO, first.commentId)).toEqual(["eyes"]);
		expect(t.forge.reactions(REPO, second.commentId)).toEqual(["eyes"]);
	});

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("keeps eyes on `@open-ship steward` when GitHub redelivers its webhook, and starts no second session", async () => {
		const t = await start(MANUAL_REVIEW_AND_STEWARD);
		const pr = await t.forge.addGitPullRequest(
			{ repo: REPO, number: 22 },
			{ base: { "src/sum.ts": "export const zero = 0;\n" }, head: { "src/sum.ts": "export const zero = 1;\n" } },
		);
		const payload = issueCommentPayload(pr, "@open-ship steward", { login: MAINTAINER, type: "User" }, 9_500);
		await t.sendWebhook("issue_comment", payload, { deliveryId: "steward-delivery" });
		await t.forge.waitFor((f) => f.comments(REPO, 22).some((c) => /waits for/i.test(c.body)));

		await t.sendWebhook("issue_comment", payload, { deliveryId: "steward-delivery" });
		await t.settle();

		expect(t.forge.reactions(REPO, 9_500)).toEqual(["eyes"]);
		expect(t.forge.comments(REPO, 22).filter((c) => /waits for/i.test(c.body))).toHaveLength(1);
	});

	it("puts confused on `@open-ship approvals resolve` with one known and one unknown Finding ID", async () => {
		const t = await start({ review: { trigger: "once" } });
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Code", paths: ["**"], verdict: { open_ship: "comments", seats: 1 }, findings: { resolution: [MAINTAINER] } }],
		});
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so an empty list sums to 1." }]);
		const pr = t.forge.addPullRequest({ repo: REPO, number: 3 });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		const id = /`(f-[0-9a-f]{8})`/.exec(t.forge.threads(REPO, 3)[0]?.comments[0]?.body ?? "")?.[1];
		expect(id).toBeDefined();

		const sent = await t.sendComment(pr, `@open-ship approvals resolve ${id} f-00000000`, { author: MAINTAINER });
		await t.forge.waitFor((f) => f.reactions(REPO, sent.commentId).length > 0);

		expect(t.forge.reactions(REPO, sent.commentId)).toEqual(["confused"]);
		expect(t.forge.threads(REPO, 3)[0]?.resolved).toBe(false);
	});

	it("leaves the Command result as it was when the Forge refuses the reaction, and writes a log line", async () => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: REPO, number: 4 });
		t.lens.replyWithFindings([]);
		t.forge.failNext("addReaction", forgeHttpError(403, "Resource not accessible by integration"));

		const sent = await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await t.reviewCompleted(pr);

		expect(t.forge.reactions(REPO, sent.commentId)).toEqual([]);
		expect(t.forge.checks(REPO).filter((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha)).toMatchObject([
			{ status: "completed", conclusion: "neutral" },
		]);
		expect(t.forge.reviews(REPO, 4)).toHaveLength(1);
		expect(t.logs.some((line) => line.includes("eyes") && line.includes(`comment ${sent.commentId}`))).toBe(true);
	});
});

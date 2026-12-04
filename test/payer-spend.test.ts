import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Usage } from "@earendil-works/pi-ai";
import { type Browser, connectPersonalSignIn, DASHBOARD_ENV, signIn, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { candidateOf, classificationMessage, verdictMessage } from "./harness/scripted-models.ts";
import { type ConfigObject, RUNTIMES, type Runtime, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const ENV = { ...DASHBOARD_ENV, OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };
const PRICES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
/** Prices high enough that one Review costs more than a few cents. */
const HIGH_PRICES = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 };

/** Personal sign-ins on, with the fallback to the Instance Credential. The lens role takes `scripted-pro` on a `scripted-sub` sign-in. */
function personalSignIns(c: ConfigObject): void {
	withDashboard(c);
	c.personal_sign_ins = {};
	c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
}

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

async function start(config: (c: ConfigObject) => void = personalSignIns): Promise<TestInstance> {
	instance = await startOn({ config, env: ENV });
	instance.now = new Date("2026-11-20T10:00:00Z");
	for (const login of ["alice", "bob"]) instance.forge.addOrgMember("acme", login);
	instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
	return instance;
}

async function member(open: TestInstance, login: string): Promise<Browser> {
	const { status, browser } = await signIn(open, login);
	expect(status).toBe(302);
	return browser;
}

/** `login` comments `@open-ship review` on a new pull request; wait for the Review. */
async function commandReview(open: TestInstance, number: number, login: string): Promise<FakePullRequest> {
	const pr = open.forge.addPullRequest({ repo: "acme/app", number });
	await open.sendComment(pr, "@open-ship review", { author: login });
	await open.reviewCompleted(pr);
	return pr;
}

function tokensOf(usages: readonly Usage[]): number {
	return usages.reduce((total, u) => total + u.totalTokens, 0);
}

describe.each(RUNTIMES)("Spend of a Run on a Personal sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("records the tokens with the Payer and no cost; the Instance Credential's calls keep their cost and no Payer", async () => {
		const open = await start();
		await open.connectPersonalSignIn("alice", "scripted-sub");
		open.subscription.prices = PRICES;
		open.verifier.prices = PRICES;
		open.subscription.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);

		const pr = await commandReview(open, 1, "alice");

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(open.verifier.calls).toBe(1);
		const mine = open.spend.total({ month: "2026-11", payer: "alice" });
		expect(mine.totalTokens).toBe(tokensOf(open.subscription.usages));
		expect(mine.totalTokens).toBeGreaterThan(0);
		expect(mine.cost ?? 0).toBe(0);
		const run = open.spend.run(open.reviewRunName(pr));
		expect(run.totalTokens).toBe(tokensOf([...open.subscription.usages, ...open.verifier.usages]));
		expect(run.cost).toBeCloseTo(open.verifier.usages[0]!.cost.total, 12);
		expect(open.spend.total({ payer: "bob" }).totalTokens).toBe(0);
	});
	it("does not stop at a Repo Spend limit that the Instance Credential reached", async () => {
		const open = await start((c) => {
			personalSignIns(c);
			c.model_roles.verifier.personal = { "scripted-sub": "scripted" };
		});
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, spend_limits: { review: 0.1 } });
		open.lens.prices = HIGH_PRICES;
		await commandReview(open, 2, "bob");
		expect(open.spend.total({ month: "2026-11", repo: "acme/app", agent: "review" }).cost).toBeGreaterThan(0.1);
		await open.connectPersonalSignIn("alice", "scripted-sub");
		open.subscription.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		open.subscription.fallback((context) => verdictMessage(candidateOf(context), "confirmed"));

		const pr = await commandReview(open, 3, "alice");

		expect(open.subscription.accessTokens).toEqual(["access-alice", "access-alice"]);
		expect(open.forge.reviews("acme/app", 3)[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
		expect(open.forge.comments("acme/app", 3).map((c) => c.body).join("\n")).not.toContain("Spend limit");
		expect(open.spend.run(open.reviewRunName(pr))).toMatchObject({ cost: null });

		// The limit still stops a Review that the Instance Credential pays for.
		const other = open.forge.addPullRequest({ repo: "acme/app", number: 4 });
		await open.sendComment(other, "@open-ship review", { author: "bob" });
		await open.forge.waitFor((f) => f.comments("acme/app", 4).some((c) => c.body.includes("did not start a Review")));
	});
});

describe.each(RUNTIMES)("A Review when the Spend left is below the expected cost of one Review (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("is not skipped when a Personal sign-in pays for all of it", async () => {
		const open = await start((c) => {
			personalSignIns(c);
			c.model_roles.verifier.personal = { "scripted-sub": "scripted" };
		});
		open.lens.prices = HIGH_PRICES;
		await commandReview(open, 2, "bob");
		await commandReview(open, 3, "bob");
		const spent = open.spend.total({ month: "2026-11", repo: "acme/app", agent: "review" }).cost ?? 0;
		// Two Reviews cost `spent`, so a quarter of it left is below the cost of one.
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, spend_limits: { review: spent * 1.25 } });
		const skipped = await commandReview(open, 4, "bob");
		expect(open.forge.checks("acme/app").find((c) => c.headSha === skipped.headSha)?.output?.title).toBe(
			"Skipped: Spend left is below the cost of one Review",
		);
		await open.connectPersonalSignIn("alice", "scripted-sub");
		open.subscription.replyWithFindings([]);

		const pr = await commandReview(open, 5, "alice");

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(open.forge.checks("acme/app").find((c) => c.headSha === pr.headSha)?.output?.title).toBe("No findings");
		expect(open.forge.comments("acme/app", 5).map((c) => c.body).join("\n")).not.toContain("Spend");
	});
});

describe.each(RUNTIMES)("Spend of a Run on a Personal sign-in with a role that the Instance Credential pays for (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("stops at a Repo Spend limit: the verifier role has no model for the Payer's provider", async () => {
		const open = await start();
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, spend_limits: { review: 0.1 } });
		open.lens.prices = HIGH_PRICES;
		await commandReview(open, 5, "bob");
		await open.connectPersonalSignIn("alice", "scripted-sub");

		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 6 });
		await open.sendComment(pr, "@open-ship review", { author: "alice" });
		await open.forge.waitFor((f) => f.comments("acme/app", 6).some((c) => c.body.includes("did not start a Review")));

		expect(open.subscription.calls).toBe(0);
	});
});

describe.each(RUNTIMES)("My Spend (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	type SpendTotal = { totalTokens: number; cost: number | null };
	type MySpend = { total: SpendTotal; agents: Record<string, SpendTotal>; repos: { repo: string; total: SpendTotal; agents: Record<string, SpendTotal> }[] };

	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("shows the signed-in Member's own tokens by Agent and Repo, and not other Members' tokens", async () => {
		const open = await start();
		const alice = await member(open, "alice");
		const bob = await member(open, "bob");
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		await connectPersonalSignIn(bob, "scripted-sub", "bob");
		await commandReview(open, 5, "alice");
		const aliceTokens = tokensOf(open.subscription.usages);
		await commandReview(open, 6, "bob");
		await commandReview(open, 7, "bob");
		expect(open.subscription.accessTokens).toEqual(["access-alice", "access-bob", "access-bob"]);
		expect(aliceTokens).toBeGreaterThan(0);

		const data = await alice.json<{ mine: MySpend }>("/spend?month=2026-11");

		expect(data.mine.total).toMatchObject({ totalTokens: aliceTokens, cost: null });
		expect(data.mine.agents.review).toMatchObject({ totalTokens: aliceTokens });
		expect(data.mine.agents.steward).toMatchObject({ totalTokens: 0 });
		expect(data.mine.repos).toEqual([
			{ repo: "acme/app", total: expect.objectContaining({ totalTokens: aliceTokens }), agents: expect.objectContaining({ review: expect.objectContaining({ totalTokens: aliceTokens }) }) },
		]);
		const bobData = await bob.json<{ mine: MySpend }>("/spend?month=2026-11");
		expect(bobData.mine.total.totalTokens).toBe(tokensOf(open.subscription.usages) - aliceTokens);
		const page = await alice.page("/spend?month=2026-11");
		expect(page.body).toContain("<h2>Paid by your AI subscription</h2>");
		expect(page.body).toContain(`id="my-total">${aliceTokens.toLocaleString("en-US")}<`);
		// A subscription paid for each call, so the total has no dollar cost.
		expect(page.body).toContain('id="total">Paid by subscription<');
	});
});

describe.each(RUNTIMES)("The payer line (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("names the Member and the provider in the Review Check details and on the Run page for a Personal sign-in", async () => {
		const open = await start();
		const alice = await member(open, "alice");
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.replyWithFindings([]);

		const pr = await commandReview(open, 8, "alice");

		const [check] = open.forge.checks("acme/app");
		expect(check!.output?.summary).toContain("Paid by @alice (scripted-sub subscription)");
		expect(check!.output?.summary).toMatch(/<!-- open-ship-severity: .* -->$/);
		const name = open.reviewRunName(pr);
		const run = await alice.json<{ run: { paidBy: unknown } }>(`/run?name=${encodeURIComponent(name)}`);
		expect(run.run.paidBy).toEqual({ type: "personal", login: "alice", provider: "scripted-sub" });
		// The Run page says it in page words: "subscription" for a Personal sign-in, with the provider by its name, as
		// "My AI subscription" names it.
		const page = (await alice.page(`/run?name=${encodeURIComponent(name)}`)).body;
		expect(page).toContain("Paid by the scripted-sub (subscription) subscription of @alice.");
	});

	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("says Instance Credential in the Review Check details and on the Run page when the Instance pays", async () => {
		const open = await start();
		const bob = await member(open, "bob");

		const pr = await commandReview(open, 9, "bob");

		const [check] = open.forge.checks("acme/app");
		expect(check!.output?.summary).toContain("Instance Credential");
		expect(check!.output?.summary).not.toContain("Paid by");
		const name = open.reviewRunName(pr);
		expect((await bob.json<{ run: { paidBy: unknown } }>(`/run?name=${encodeURIComponent(name)}`)).run.paidBy).toEqual({ type: "instance" });
		const page = (await bob.page(`/run?name=${encodeURIComponent(name)}`)).body;
		// The Run page says it in page words: "the AI account of this Open Ship" for the Instance Credential.
		expect(page).toContain("Paid by the AI account of this Open Ship.");
		expect(page).not.toContain("subscription of @");
	});
});

describe.each(RUNTIMES)("The payer line of the Steward and the Classifiers (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
	const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("is in the Steward comments that say the session waits and what it pushed", async () => {
		const open = (instance = await startOn());
		const pr = await open.forge.addGitPullRequest(
			{ repo: "acme/app", number: 10 },
			{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
		);
		await open.sendComment(pr, "@open-ship steward");
		await open.forge.waitFor((f) => f.comments("acme/app", 10).some((c) => c.body.includes("waits for")));
		open.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		open.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		open.steward.replyWithToolCall("finish_steward", { summary: "The total starts at 0 now." });
		open.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		await open.sendCheckRun(pr, { name: "test", conclusion: "failure" });
		await open.forge.waitFor((f) => f.comments("acme/app", 10).some((c) => c.body.includes("pushed 1 commit")));

		const comments = open.forge.comments("acme/app", 10).map((c) => c.body);
		expect(comments.find((c) => c.includes("waits for"))).toContain("Instance Credential");
		expect(comments.find((c) => c.includes("pushed 1 commit"))).toContain("Instance Credential");
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("is beside each Classifier answer in the Approvals Check details", async () => {
		const open = (instance = await startOn());
		open.forge.setPolicy("acme/app", {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: "comments", seats: 2 }, override: [{ if: "repo/change_risk <= medium", verdict: { seats: 1 } }] }],
		});
		open.forge.setClassifier("acme/app", "change_risk", {
			version: 1,
			description: "How risky is this change to ship?",
			model: "classifier",
			prompt: "Rate how risky this change is to ship.",
			outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
		});
		open.classifier.reply(classificationMessage({ risk: "low" }));
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 11 });
		await open.sendPullRequest("opened", pr);

		const check = await open.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(check.output?.summary).toContain("`repo/change_risk`: risk = low · Instance Credential");
	});
});

describe.each(RUNTIMES)("Spend limits and the payer line of other Runs on a Personal sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
	const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("starts the Steward session of a Member at a Steward Spend limit and names the Member in its comment", async () => {
		const open = await start((c) => {
			withDashboard(c);
			c.personal_sign_ins = {};
			c.model_roles.steward.personal = { "scripted-sub": "scripted" };
		});
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "manual" }, spend_limits: { steward: 0 } });
		await connectPersonalSignIn(await member(open, "alice"), "scripted-sub", "alice");
		const pr = await open.forge.addGitPullRequest(
			{ repo: "acme/app", number: 12 },
			{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
		);

		await open.sendComment(pr, "@open-ship steward", { author: "alice" });
		await open.forge.waitFor((f) => f.comments("acme/app", 12).some((c) => c.body.includes("waits for")));

		const comments = open.forge.comments("acme/app", 12).map((c) => c.body);
		expect(comments.find((c) => c.includes("waits for"))).toContain("Paid by @alice (scripted-sub subscription)");
		expect(comments.join("\n")).not.toContain("Spend limit");
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("runs the Classifier of an opener with a Personal sign-in at an Approvals Spend limit and names the opener beside the answer", async () => {
		const open = await start((c) => {
			withDashboard(c);
			c.personal_sign_ins = {};
			c.model_roles.classifier.personal = { "scripted-sub": "scripted" };
		});
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, spend_limits: { approvals: 0 } });
		open.forge.setPolicy("acme/app", {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: "comments", seats: 2 }, override: [{ if: "repo/change_risk <= medium", verdict: { seats: 1 } }] }],
		});
		open.forge.setClassifier("acme/app", "change_risk", {
			version: 1,
			description: "How risky is this change to ship?",
			model: "classifier",
			prompt: "Rate how risky this change is to ship.",
			outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
		});
		await connectPersonalSignIn(await member(open, "alice"), "scripted-sub", "alice");
		open.subscription.reply(classificationMessage({ risk: "low" }));
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 13, author: "alice" });
		await open.sendPullRequest("opened", pr);

		const check = await open.approvalsCheck(pr, "Passed with no approval from Open Ship");

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(check.output?.summary).toContain("`repo/change_risk`: risk = low · Paid by @alice (scripted-sub subscription)");
	});
});

describe.each(RUNTIMES)("AI spend of a pull request on a Personal sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("shows Paid by subscription on the pull request page when the calls have tokens and no cost", async () => {
		const open = await start((c) => {
			personalSignIns(c);
			c.model_roles.verifier.personal = { "scripted-sub": "scripted" };
		});
		const alice = await member(open, "alice");
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		open.subscription.fallback((context) => verdictMessage(candidateOf(context), "confirmed"));
		await commandReview(open, 8, "alice");

		const data = await alice.json<{ spend: { cost: number | null; totalTokens: number } }>("/pulls/acme/app/8");
		expect(data.spend.cost).toBeNull();
		expect(data.spend.totalTokens).toBeGreaterThan(0);
		const page = await alice.page("/pulls/acme/app/8");
		expect(page.body).toContain("Paid by subscription");
		expect(page.body).not.toContain("$0.00");
	});
});

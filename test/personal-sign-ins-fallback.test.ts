import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { type Browser, connectPersonalSignIn, DASHBOARD_ENV, type MySignIn, signIn, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";

// What pays when the Payer has no working Personal sign-in (`personal_sign_ins.fallback`), and what happens when the
// provider rejects a Personal sign-in. TestInstance.settle() is not used here: under `fallback: none` its Review
// does not start.

const ENV = { ...DASHBOARD_ENV, OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };
const PUBLIC_URL = "https://ship.example";
const MY_SIGN_IN = `${PUBLIC_URL}/me/sign-in`;

/**
 * Personal sign-ins on: the lens role takes `scripted-pro` on a `scripted-sub` sign-in, and the verifier role
 * `scripted`. A Review has a model for that provider in each of its roles.
 */
function personalSignIns(fallback: "instance" | "none" | undefined): (c: ConfigObject) => void {
	return (c) => {
		withDashboard(c);
		c.dashboard.public_url = PUBLIC_URL;
		c.personal_sign_ins = fallback === undefined ? {} : { fallback };
		c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
		c.model_roles.verifier.personal = { "scripted-sub": "scripted" };
	};
}

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

async function start(fallback: "instance" | "none" | undefined, repoConfig: Record<string, unknown> = { review: { trigger: "manual" } }): Promise<TestInstance> {
	instance = await TestInstance.start({ config: personalSignIns(fallback), env: ENV });
	for (const login of ["alice", "bob"]) instance.forge.addOrgMember("acme", login);
	instance.forge.setRepoConfig("acme/app", repoConfig);
	return instance;
}

async function member(open: TestInstance, login: string): Promise<Browser> {
	const { status, browser } = await signIn(open, login);
	expect(status).toBe(302);
	return browser;
}

/** `login` comments `@open-ship review` on a new pull request; wait for the Review Check to complete. */
async function commandReview(open: TestInstance, number: number, login: string): Promise<FakePullRequest> {
	const pr = open.forge.addPullRequest({ repo: "acme/app", number });
	await open.sendComment(pr, "@open-ship review", { author: login });
	await open.reviewCompleted(pr);
	return pr;
}

/** A bot opens a pull request, which starts an automatic Review; wait for the Review Check to complete. */
async function botPullRequest(open: TestInstance, number: number): Promise<FakePullRequest> {
	const pr = open.forge.addPullRequest({ repo: "acme/app", number, author: "renovate[bot]", authorType: "Bot" });
	await open.sendPullRequest("opened", pr);
	await open.reviewCompleted(pr);
	return pr;
}

/** The comments of Open Ship that link to "My sign-in". */
function signInComments(open: TestInstance, number: number): string[] {
	return open.forge
		.comments("acme/app", number)
		.map((c) => c.body)
		.filter((body) => body.includes("/me/sign-in"));
}

function reviewCheck(open: TestInstance, pr: FakePullRequest) {
	const check = open.forge.checks("acme/app").find((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha);
	if (!check?.output) throw new Error(`No Review Check output on #${pr.number}`);
	return { ...check, output: check.output };
}

describe("fallback: none", () => {
	it("does not start a Command Review of a Member with no sign-in: one comment with the link, and a neutral Check", async () => {
		const open = await start("none");

		const pr = await commandReview(open, 1, "bob");

		expect(open.lens.calls + open.verifier.calls + open.subscription.calls).toBe(0);
		const comments = signInComments(open, 1);
		expect(comments).toHaveLength(1);
		expect(comments[0]).toContain("@bob has no working Personal sign-in");
		expect(comments[0]).toContain(MY_SIGN_IN);
		const check = reviewCheck(open, pr);
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check.output.title).toBe("Not started: no Personal sign-in pays");
		expect(check.output.summary).toContain("@bob has no working Personal sign-in");
		expect(check.output.summary).toContain(MY_SIGN_IN);
	});

	it("does not start a Run with no Payer, such as the automatic Review of a pull request that a bot opened", async () => {
		const open = await start("none", { review: { trigger: "once" } });

		const pr = await botPullRequest(open, 2);

		expect(open.lens.calls + open.verifier.calls + open.subscription.calls).toBe(0);
		const comments = signInComments(open, 2);
		expect(comments).toHaveLength(1);
		expect(comments[0]).toContain("No Member pays for this Run");
		const check = reviewCheck(open, pr);
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check.output.summary).toContain("No Member pays for this Run");
	});

	it("starts the Command Review of a Member with a working sign-in", async () => {
		const open = await start("none");
		await connectPersonalSignIn(await member(open, "alice"), "scripted-sub", "alice");

		await commandReview(open, 3, "alice");

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(signInComments(open, 3)).toEqual([]);
	});
});

/** `personalSignIns(fallback)` with no Credential: each Model role names a built-in provider and no `credential`. */
function noInstanceCredential(fallback: "instance" | "none"): (c: ConfigObject) => void {
	return (c) => {
		personalSignIns(fallback)(c);
		delete c.credentials;
		for (const role of Object.values(c.model_roles)) delete (role as ConfigObject).credential;
	};
}

describe("fallback: none with no Instance Credential", () => {
	const env = { ...ENV, SCRIPTED_API_KEY: undefined };

	it("passes check-config, which makes no model call", async () => {
		instance = await TestInstance.start({ boot: false, config: noInstanceCredential("none"), env });

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output).toMatchObject({ code: 0, stderr: "" });
		expect(output.stdout).toContain("is valid.");
		expect(output.stdout).toContain("Personal sign-ins: on, fallback: none");
		expect(output.stdout).not.toContain("Credential ");
		expect(instance.lens.calls + instance.verifier.calls + instance.subscription.calls).toBe(0);
	});

	it("serves: a Personal sign-in pays for a Review, and a Run with no Payer makes no model call", async () => {
		instance = await TestInstance.start({ config: noInstanceCredential("none"), env });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		await connectPersonalSignIn(await member(open, "alice"), "scripted-sub", "alice");

		const paid = await commandReview(open, 4, "alice");

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(reviewCheck(open, paid).output.summary).toContain("Paid by @alice (scripted-sub subscription)");
		const subscriptionCalls = open.subscription.calls;

		const unpaid = await botPullRequest(open, 5);

		expect(open.lens.calls + open.verifier.calls).toBe(0);
		expect(open.subscription.calls).toBe(subscriptionCalls);
		const check = reviewCheck(open, unpaid);
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check.output.summary).toContain("No Member pays for this Run");
	});

	it("still needs a Credential for each Model role on a built-in provider with fallback: instance", async () => {
		await expect(TestInstance.start({ config: noInstanceCredential("instance"), env })).rejects.toThrow(
			"model_roles.lens.credential: is required for a built-in provider",
		);
		await expect(TestInstance.start({ boot: false, config: noInstanceCredential("instance"), env }).then((i) => (instance = i).checkConfig())).rejects.toThrow(
			"model_roles.lens.credential: is required for a built-in provider",
		);
	});
});

describe("fallback: none and a role with no model for the Payer's provider", () => {
	it("does not start a Run of a Member whose sign-in has no model for one of its roles, and names the role", async () => {
		instance = await TestInstance.start({
			config: (c) => {
				personalSignIns("none")(c);
				delete c.model_roles.verifier.personal;
			},
			env: ENV,
		});
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
		await connectPersonalSignIn(await member(open, "alice"), "scripted-sub", "alice");

		const pr = await commandReview(open, 18, "alice");

		expect(open.lens.calls + open.verifier.calls + open.subscription.calls).toBe(0);
		const comments = signInComments(open, 18);
		expect(comments).toHaveLength(1);
		expect(comments[0]).toContain("has no model for the verifier role");
		expect(comments[0]).toContain(MY_SIGN_IN);
		const check = reviewCheck(open, pr);
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check.output.title).toBe("Not started: no Personal sign-in pays");
		expect(check.output.summary).toContain("has no model for the verifier role");
	});
});

describe("fallback: none and the Spend limits", () => {
	it("a Run that nothing pays for gets the no-sign-in comment, not a Spend stop, also when the Instance Spend limit is reached", async () => {
		instance = await TestInstance.start({
			config: (c) => {
				personalSignIns("none")(c);
				c.spend_limit = 0;
			},
			env: ENV,
		});
		const open = instance;
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });

		const pr = await commandReview(open, 17, "bob");

		const comments = open.forge.comments("acme/app", 17).map((c) => c.body);
		expect(comments.filter((c) => c.includes("Spend limit"))).toEqual([]);
		expect(signInComments(open, 17)).toHaveLength(1);
		expect(reviewCheck(open, pr).output).toMatchObject({ title: "Not started: no Personal sign-in pays" });
		expect(reviewCheck(open, pr).output.summary).toContain("Not paid: no working Personal sign-in");
	});
});

describe("fallback: instance (the default)", () => {
	it("uses the Instance Credential for a Member with no sign-in and for a Run with no Payer", async () => {
		const open = await start(undefined, { review: { trigger: "once" } });

		const command = open.forge.addPullRequest({ repo: "acme/app", number: 4, author: "bob" });
		await open.sendComment(command, "@open-ship review", { author: "bob" });
		await open.reviewCompleted(command);
		await botPullRequest(open, 5);

		expect(open.lens.calls).toBeGreaterThanOrEqual(2);
		expect(open.subscription.calls).toBe(0);
		expect([...signInComments(open, 4), ...signInComments(open, 5)]).toEqual([]);
		expect(reviewCheck(open, command).output.title).toBe("No findings");
	});
});

describe("A Personal sign-in that the provider rejects", () => {
	it("ends the Run, posts one comment that names the Member, and My sign-in shows needs reconnect", async () => {
		const open = await start(undefined);
		const alice = await member(open, "alice");
		open.subscription.signInLifetimeMs = -1_000;
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.refreshError = "invalid_grant: refresh token revoked";

		const pr = await commandReview(open, 6, "alice");

		expect(open.subscription.accessTokens).toEqual([]);
		expect(open.lens.calls).toBe(0);
		const comments = signInComments(open, 6);
		expect(comments).toHaveLength(1);
		expect(comments[0]).toContain("rejected the Personal sign-in of @alice");
		expect(comments[0]).toContain(MY_SIGN_IN);
		const check = reviewCheck(open, pr);
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check.output.title).toBe("Stopped: Personal sign-in rejected");
		expect((await alice.json<MySignIn>("/me/sign-in")).signIn).toMatchObject({ provider: "scripted-sub", state: "needs-reconnect" });
		expect((await alice.page("/me/sign-in")).body).toContain("needs reconnect");
	});

	it("makes the next Run of that Member use the fallback, until the Member connects again", async () => {
		const open = await start(undefined);
		const alice = await member(open, "alice");
		open.subscription.signInLifetimeMs = -1_000;
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.refreshError = "invalid_grant: refresh token revoked";
		await commandReview(open, 7, "alice");
		const refreshes = open.subscription.refreshes;

		await commandReview(open, 8, "alice");

		expect(open.lens.calls).toBe(1);
		expect(open.subscription.refreshes).toBe(refreshes);
		expect(signInComments(open, 8)).toEqual([]);

		open.subscription.refreshError = undefined;
		open.subscription.signInLifetimeMs = 3_600_000;
		const { done } = await connectPersonalSignIn(alice, "scripted-sub", "alice-again");
		expect(done.signIn).toMatchObject({ state: "working" });
		await commandReview(open, 9, "alice");

		expect(open.lens.calls).toBe(1);
		expect(open.subscription.accessTokens).toEqual(["access-alice-again"]);
	});

	it("does not start the next Run of that Member with fallback: none", async () => {
		const open = await start("none");
		const alice = await member(open, "alice");
		open.subscription.signInLifetimeMs = -1_000;
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.refreshError = "invalid_grant: refresh token revoked";
		await commandReview(open, 10, "alice");

		const pr = await commandReview(open, 11, "alice");

		expect(open.lens.calls + open.subscription.calls).toBe(0);
		expect(signInComments(open, 11)[0]).toContain("@alice has no working Personal sign-in");
		expect(reviewCheck(open, pr).output.title).toBe("Not started: no Personal sign-in pays");
	});
});

describe("A refresh that fails for a passing reason", () => {
	it("leaves the state working: an HTTP 400 with no OAuth error code is no rejection", async () => {
		const open = await start(undefined);
		const alice = await member(open, "alice");
		open.subscription.signInLifetimeMs = -1_000;
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.refreshError = "Token refresh failed (400): temporarily_unavailable";

		await commandReview(open, 19, "alice");

		expect(open.subscription.accessTokens).toEqual([]);
		expect(signInComments(open, 19)).toEqual([]);
		expect((await alice.json<MySignIn>("/me/sign-in")).signIn).toMatchObject({ state: "working" });
	});
});

describe("A usage-limit error on a Personal sign-in", () => {
	it("is reported as a model error and leaves the state working", async () => {
		const open = await start(undefined);
		const alice = await member(open, "alice");
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: "You have hit your ChatGPT usage limit (plus plan)." }));

		const pr = await commandReview(open, 12, "alice");

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(reviewCheck(open, pr).output.title).toBe("Review did not finish");
		expect(signInComments(open, 12)).toEqual([]);
		const live = await alice.live(open.reviewRunName(pr));
		await live.waitFor((view) => view.agents.some((a: { failure?: string }) => a.failure?.includes("usage limit")));
		live.close();
		expect((await alice.json<MySignIn>("/me/sign-in")).signIn).toMatchObject({ state: "working" });
	});
});

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

/** Wait until a comment of Open Ship on pull request `number` matches `pattern`, then let the Run end. */
async function commentLike(open: TestInstance, number: number, pattern: RegExp): Promise<string[]> {
	await open.forge.waitFor(() => open.forge.comments("acme/app", number).some((c) => pattern.test(c.body)));
	await new Promise((resolve) => setTimeout(resolve, 300));
	return open.forge.comments("acme/app", number).map((c) => c.body);
}

describe("fallback: none for the Runs that the opener pays for, and for the Steward", () => {
	it("does not start the automatic Review of a Member with no sign-in, and starts it on the opener's sign-in", async () => {
		const open = await start("none", { review: { trigger: "once" } });
		await connectPersonalSignIn(await member(open, "alice"), "scripted-sub", "alice");

		const unpaid = open.forge.addPullRequest({ repo: "acme/app", number: 13, author: "bob" });
		await open.sendPullRequest("opened", unpaid);
		await open.reviewCompleted(unpaid);
		const paid = open.forge.addPullRequest({ repo: "acme/app", number: 14, author: "alice" });
		await open.sendPullRequest("opened", paid);
		await open.reviewCompleted(paid);

		expect(open.lens.calls).toBe(0);
		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		const comments = signInComments(open, 13);
		expect(comments).toHaveLength(1);
		expect(comments[0]).toContain("**Open Ship** did not start this Review: @bob has no working Personal sign-in");
		expect(comments[0]).toContain(MY_SIGN_IN);
		expect(reviewCheck(open, unpaid)).toMatchObject({ conclusion: "neutral", output: { title: "Not started: no Personal sign-in pays" } });
		expect(signInComments(open, 14)).toEqual([]);
	});

	it("does not start a Steward session of a Member with no sign-in: one comment with the link, and no round", async () => {
		const open = await start("none", { review: { trigger: "manual" }, steward: { mode: "manual" } });
		const pr = await open.forge.addGitPullRequest(
			{ repo: "acme/app", number: 15, author: "carol" },
			{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
		);
		open.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "FAIL test/sum.test.ts > sum of no values" });

		await open.sendLabel("labeled", pr, "open-ship-steward", { author: "bob" });
		const comments = await commentLike(open, 15, /Open Ship Steward\*\* did not start/);

		expect(open.steward.calls + open.subscription.calls).toBe(0);
		expect(comments.filter((c) => c.includes("Open Ship Steward"))).toHaveLength(1);
		expect(comments.find((c) => c.includes("Open Ship Steward"))).toContain(
			"**Open Ship Steward** did not start: @bob has no working Personal sign-in",
		);
		expect(signInComments(open, 15)[0]).toContain(MY_SIGN_IN);
		expect(open.forge.pushes).toEqual([]);
	});

	it("does not start a Classifier run on a pull request that a bot opened, and says that no Member pays", async () => {
		const open = await start("none");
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
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 16, author: "renovate[bot]", authorType: "Bot" });

		await open.sendPullRequest("opened", pr);
		const comments = await commentLike(open, 16, /Classifier run/);

		expect(open.classifier.calls + open.subscription.calls).toBe(0);
		const stopped = comments.filter((c) => c.includes("Classifier run"));
		expect(stopped).toHaveLength(1);
		expect(stopped[0]).toContain("**Open Ship** did not start a Classifier run: No Member pays for this Run");
	});
});

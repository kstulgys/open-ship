import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Browser, connectPersonalSignIn, DASHBOARD_ENV, type MySignIn, signIn, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { candidateOf, classificationMessage, verdictMessage } from "./harness/scripted-models.ts";
import { type ConfigObject, RUNTIMES, type Runtime, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});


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
	instance = await startOn({ config: personalSignIns(fallback), env: ENV });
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

/** The comments of Open Ship that link to "My AI subscription". */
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

describe.each(RUNTIMES)("fallback: none (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("tells a Member with no sign-in, and a Member whose sign-in the provider rejected, that their Runs do not start", async () => {
		const open = await start("none");
		const alice = await member(open, "alice");

		expect((await alice.page("/me/sign-in")).body).toContain(
			"You have not connected an AI subscription. Until you do, the Runs that you cause do not start.",
		);
		open.subscription.signInLifetimeMs = -1_000;
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.refreshError = "invalid_grant: refresh token revoked";
		await commandReview(open, 60, "alice");

		const page = (await alice.page("/me/sign-in")).body;
		expect(page).toContain("Needs reconnect");
		expect(page).toContain("The provider rejected your sign-in. Connect your subscription again. Until you do, the Runs that you cause do not start.");
		expect(page).toContain("Connect again</button>");
	});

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
		await open.connectPersonalSignIn("alice", "scripted-sub");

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

describe.each(RUNTIMES)("fallback: none with no Instance Credential (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const env = { ...ENV, SCRIPTED_API_KEY: undefined };

	it("passes check-config, which makes no model call", async () => {
		instance = await startOn({ boot: false, config: noInstanceCredential("none"), env });

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output).toMatchObject({ code: 0, stderr: "" });
		expect(output.stdout).toContain("is valid.");
		expect(output.stdout).toContain("Personal sign-ins: on, fallback: none");
		expect(output.stdout).not.toContain("Credential ");
		expect(instance.lens.calls + instance.verifier.calls + instance.subscription.calls).toBe(0);
	});

	it("serves: a Personal sign-in pays for a Review, and a Run with no Payer makes no model call", async () => {
		instance = await startOn({ config: noInstanceCredential("none"), env });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		await open.connectPersonalSignIn("alice", "scripted-sub");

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
		await expect(startOn({ config: noInstanceCredential("instance"), env })).rejects.toThrow(
			"model_roles.lens.credential: is required for a built-in provider",
		);
		await expect(startOn({ boot: false, config: noInstanceCredential("instance"), env }).then((i) => (instance = i).checkConfig())).rejects.toThrow(
			"model_roles.lens.credential: is required for a built-in provider",
		);
	});
});

describe.each(RUNTIMES)("fallback: none and a role with no model for the Payer's provider (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("does not start a Run of a Member whose sign-in has no model for one of its roles, and names the role", async () => {
		instance = await startOn({
			config: (c) => {
				personalSignIns("none")(c);
				delete c.model_roles.verifier.personal;
			},
			env: ENV,
		});
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
		await open.connectPersonalSignIn("alice", "scripted-sub");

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

describe.each(RUNTIMES)("fallback: none and the Spend limits (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("a Run that nothing pays for gets the no-sign-in comment, not a Spend stop, also when the Instance Spend limit is reached", async () => {
		instance = await startOn({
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

describe.each(RUNTIMES)("fallback: instance (the default) (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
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

describe.each(RUNTIMES)("A Personal sign-in that the provider rejects (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("ends the Run, posts one comment that names the Member, and My AI subscription shows Needs reconnect", async () => {
		const open = await start(undefined);
		open.subscription.signInLifetimeMs = -1_000;
		await open.connectPersonalSignIn("alice", "scripted-sub");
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
		// The dashboard is not on the Instance program yet: ticket 08 moves it.
		if (runtime === "old") {
			const alice = await member(open, "alice");
			expect((await alice.json<MySignIn>("/me/sign-in")).signIn).toMatchObject({ provider: "scripted-sub", state: "needs-reconnect" });
			expect((await alice.page("/me/sign-in")).body).toContain("Needs reconnect");
		}
	});

	it("makes the next Run of that Member use the fallback, until the Member connects again", async () => {
		const open = await start(undefined);
		open.subscription.signInLifetimeMs = -1_000;
		await open.connectPersonalSignIn("alice", "scripted-sub");
		open.subscription.refreshError = "invalid_grant: refresh token revoked";
		await commandReview(open, 7, "alice");
		const refreshes = open.subscription.refreshes;

		await commandReview(open, 8, "alice");

		expect(open.lens.calls).toBe(1);
		expect(open.subscription.refreshes).toBe(refreshes);
		expect(signInComments(open, 8)).toEqual([]);

		open.subscription.refreshError = undefined;
		open.subscription.signInLifetimeMs = 3_600_000;
		await open.connectPersonalSignIn("alice", "scripted-sub", "alice-again");
		await commandReview(open, 9, "alice");

		expect(open.lens.calls).toBe(1);
		expect(open.subscription.accessTokens).toEqual(["access-alice-again"]);
	});

	it("does not start the next Run of that Member with fallback: none", async () => {
		const open = await start("none");
		open.subscription.signInLifetimeMs = -1_000;
		await open.connectPersonalSignIn("alice", "scripted-sub");
		open.subscription.refreshError = "invalid_grant: refresh token revoked";
		await commandReview(open, 10, "alice");

		const pr = await commandReview(open, 11, "alice");

		expect(open.lens.calls + open.subscription.calls).toBe(0);
		expect(signInComments(open, 11)[0]).toContain("@alice has no working Personal sign-in");
		expect(reviewCheck(open, pr).output.title).toBe("Not started: no Personal sign-in pays");
	});
});

describe.each(RUNTIMES)("A refresh that fails for a passing reason (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("leaves the state working: an HTTP 400 with no OAuth error code is no rejection", async () => {
		const open = await start(undefined);
		open.subscription.signInLifetimeMs = -1_000;
		await open.connectPersonalSignIn("alice", "scripted-sub");
		open.subscription.refreshError = "Token refresh failed (400): temporarily_unavailable";

		await commandReview(open, 19, "alice");

		expect(open.subscription.accessTokens).toEqual([]);
		expect(signInComments(open, 19)).toEqual([]);
		// The dashboard is not on the Instance program yet: ticket 08 moves it.
		if (runtime === "old") expect((await (await member(open, "alice")).json<MySignIn>("/me/sign-in")).signIn).toMatchObject({ state: "working" });
	});
});

describe.each(RUNTIMES)("A usage-limit error on a Personal sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	// The dashboard and the live Run view are not on the Instance program yet: tickets 07 and 08 move them.
	it.skipIf(runtime === "alchemy")("is reported as a model error and leaves the state working", async () => {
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

describe.each(RUNTIMES)("fallback: none for the Runs that the opener pays for, and for the Steward (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("does not start the automatic Review of a Member with no sign-in, and starts it on the opener's sign-in", async () => {
		const open = await start("none", { review: { trigger: "once" } });
		await open.connectPersonalSignIn("alice", "scripted-sub");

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

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("does not start a Steward session of a Member with no sign-in: one comment with the link, and no round", async () => {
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

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("does not start a Classifier run on a pull request that a bot opened, and says that no Member pays", async () => {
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

/**
 * Personal sign-ins with `fallback: payer`, and no Instance Credential. `fallback_payer` is `Alice`, not `alice`, on
 * purpose: the Instance compares it with GitHub logins in lower case, so the Member alice is the Fallback Payer.
 */
function fallbackPayer(c: ConfigObject): void {
	noInstanceCredential("instance")(c);
	c.personal_sign_ins = { fallback: "payer", fallback_payer: "Alice" };
}

/** `fallbackPayer` with a model for each Model role on a `scripted-sub` sign-in. */
function everyRole(c: ConfigObject): void {
	fallbackPayer(c);
	c.model_roles.steward.personal = { "scripted-sub": "scripted" };
	c.model_roles.classifier.personal = { "scripted-sub": "scripted" };
}

async function startPayer(repoConfig: Record<string, unknown> = { review: { trigger: "manual" } }, config: (c: ConfigObject) => void = fallbackPayer): Promise<TestInstance> {
	instance = await startOn({ config, env: { ...ENV, SCRIPTED_API_KEY: undefined } });
	for (const login of ["alice", "bob"]) instance.forge.addOrgMember("acme", login);
	instance.forge.setRepoConfig("acme/app", repoConfig);
	return instance;
}

describe.each(RUNTIMES)("fallback: payer (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("runs the Command Review of a Member with no sign-in on the Fallback Payer's sign-in, and the payer line says so", async () => {
		const open = await startPayer();
		await open.connectPersonalSignIn("alice", "scripted-sub");

		const pr = await commandReview(open, 30, "bob");

		expect(open.subscription.accessTokens.length).toBeGreaterThan(0);
		expect(new Set(open.subscription.accessTokens)).toEqual(new Set(["access-alice"]));
		expect(open.lens.calls + open.verifier.calls).toBe(0);
		expect(signInComments(open, 30)).toEqual([]);
		expect(reviewCheck(open, pr).output.summary).toContain("Paid by @alice (scripted-sub subscription, Fallback Payer)");
	});

	it("runs a Run with no Payer, such as the automatic Review of a pull request that a bot opened, on the Fallback Payer's sign-in", async () => {
		const open = await startPayer({ review: { trigger: "once" } });
		await open.connectPersonalSignIn("alice", "scripted-sub");

		const pr = await botPullRequest(open, 31);

		expect(new Set(open.subscription.accessTokens)).toEqual(new Set(["access-alice"]));
		expect(signInComments(open, 31)).toEqual([]);
		expect(reviewCheck(open, pr).output.summary).toContain("Paid by @alice (scripted-sub subscription, Fallback Payer)");
	});

	it("runs the Run of a Member whose sign-in has no model for one of its roles on the Fallback Payer's sign-in", async () => {
		const open = await startPayer({ review: { trigger: "manual" } }, (c) => {
			fallbackPayer(c);
			c.model_roles.lens.personal = { "scripted-sub": "scripted-pro", "scripted-sub-b": "scripted" };
		});
		await open.connectPersonalSignIn("alice", "scripted-sub");
		await open.connectPersonalSignIn("bob", "scripted-sub-b");

		const pr = await commandReview(open, 32, "bob");

		expect(open.subscriptionB.calls).toBe(0);
		expect(new Set(open.subscription.accessTokens)).toEqual(new Set(["access-alice"]));
		expect(signInComments(open, 32)).toEqual([]);
		expect(reviewCheck(open, pr).output.summary).toContain("Paid by @alice (scripted-sub subscription, Fallback Payer)");
	});

	it("runs the Command Review of a Member with a working sign-in on that Member's own sign-in", async () => {
		const open = await startPayer();
		await open.connectPersonalSignIn("alice", "scripted-sub");
		await open.connectPersonalSignIn("bob", "scripted-sub");

		const pr = await commandReview(open, 33, "bob");

		expect(new Set(open.subscription.accessTokens)).toEqual(new Set(["access-bob"]));
		const summary = reviewCheck(open, pr).output.summary;
		expect(summary).toContain("Paid by @bob (scripted-sub subscription)");
		expect(summary).not.toContain("Fallback Payer");
	});

	// The in-memory hosts keep nothing across a restart, and this case boots the Instance again in the middle of a model call.
	it.skipIf(runtime === "alchemy")("keeps the Fallback Payer across a restart: the calls after the restart use the same sign-in", async () => {
		const open = await startPayer();
		await open.connectPersonalSignIn("alice", "scripted-sub");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 34 });
		const held = open.subscription.hold();
		await open.sendComment(pr, "@open-ship review", { author: "bob" });
		await held.reached;

		await open.stop();
		open.subscription.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		open.subscription.fallback((context) => verdictMessage(candidateOf(context), "confirmed"));
		await open.boot();
		await open.reviewCompleted(pr);

		// The held Lens call, the Lens call again after the restart, then the verifier that started after it.
		expect(open.subscription.accessTokens).toEqual(["access-alice", "access-alice", "access-alice"]);
		expect(open.lens.calls + open.verifier.calls).toBe(0);
		expect(reviewCheck(open, pr).output.summary).toContain("Paid by @alice (scripted-sub subscription, Fallback Payer)");
	});
});

describe.each(RUNTIMES)("fallback: payer in the Instance config (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const env = { ...ENV, SCRIPTED_API_KEY: undefined };

	it("passes check-config with no Instance Credential, which makes no model call and names the Fallback Payer", async () => {
		instance = await startOn({ boot: false, config: fallbackPayer, env });

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output).toMatchObject({ code: 0, stderr: "" });
		expect(output.stdout).toContain("is valid.");
		expect(output.stdout).toContain("Personal sign-ins: on, fallback: payer, Fallback Payer: @alice");
		expect(output.stdout).not.toContain("Credential ");
		expect(instance.lens.calls + instance.verifier.calls + instance.subscription.calls).toBe(0);
	});

	for (const [name, settings, error] of [
		["fallback: payer with no fallback_payer", { fallback: "payer" }, "personal_sign_ins.fallback_payer: is required with fallback: payer"],
		["fallback_payer with fallback: none", { fallback: "none", fallback_payer: "alice" }, "personal_sign_ins.fallback_payer: is only for fallback: payer (fallback: none)"],
		["fallback_payer with the default fallback", { fallback_payer: "alice" }, "personal_sign_ins.fallback_payer: is only for fallback: payer (fallback: instance)"],
		["a fallback_payer that is no GitHub login", { fallback: "payer", fallback_payer: "@alice" }, "personal_sign_ins.fallback_payer: is not a GitHub login: @alice"],
		["a fallback_payer that starts with a hyphen", { fallback: "payer", fallback_payer: "-alice" }, "personal_sign_ins.fallback_payer: is not a GitHub login: -alice"],
		["a fallback_payer longer than 39 characters", { fallback: "payer", fallback_payer: "a".repeat(40) }, "personal_sign_ins.fallback_payer: is not a GitHub login"],
	] as const) {
		it(`refuses ${name}: the Instance does not start, and check-config fails`, async () => {
			const config = (c: ConfigObject) => {
				personalSignIns(undefined)(c);
				c.personal_sign_ins = settings;
			};
			await expect(startOn({ config, env: ENV })).rejects.toThrow(error);
			await expect(startOn({ boot: false, config, env: ENV }).then((i) => (instance = i).checkConfig())).rejects.toThrow(error);
		});
	}
});

describe.each(RUNTIMES)("fallback: payer with a login that has a double or a trailing hyphen (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	// Some old GitHub accounts have such a login, and the Control plane writes the login that GitHub gives.
	for (const login of ["old--account", "old-account-"]) {
		it(`accepts fallback_payer: ${login}: check-config passes and names the Fallback Payer`, async () => {
			instance = await startOn({
				boot: false,
				config: (c) => {
					fallbackPayer(c);
					c.personal_sign_ins = { fallback: "payer", fallback_payer: login };
				},
				env: { ...ENV, SCRIPTED_API_KEY: undefined },
			});

			const output = await instance.checkConfigOutput({ skipSandbox: true });

			expect(output).toMatchObject({ code: 0, stderr: "" });
			expect(output.stdout).toContain(`Personal sign-ins: on, fallback: payer, Fallback Payer: @${login}`);
		});
	}
});

describe.each(RUNTIMES)("fallback: payer, the payer line and the Spend (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const BASE = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
	const BROKEN = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

	/** `everyRole` with each Spend limit at 0. */
	function noSpend(c: ConfigObject): void {
		everyRole(c);
		c.spend_limit = 0;
	}

	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("shows the payer line on the Run page, and counts the tokens in the Fallback Payer's My Spend, not in the Spend limits", async () => {
		const open = await startPayer({ review: { trigger: "manual" } }, noSpend);
		open.now = new Date("2026-11-20T10:00:00Z");
		const alice = await member(open, "alice");
		const bob = await member(open, "bob");
		await connectPersonalSignIn(alice, "scripted-sub", "alice");

		const pr = await commandReview(open, 40, "bob");

		const tokens = open.subscription.usages.reduce((total, u) => total + u.totalTokens, 0);
		expect(tokens).toBeGreaterThan(0);
		expect(open.forge.comments("acme/app", 40).map((c) => c.body).join("\n")).not.toContain("Spend limit");
		const name = encodeURIComponent(open.reviewRunName(pr));
		expect((await bob.json<{ run: { paidBy: unknown } }>(`/run?name=${name}`)).run.paidBy).toEqual({
			type: "personal",
			login: "alice",
			provider: "scripted-sub",
			fallbackPayer: true,
		});
		// The Run page says it in page words: "backup subscription" for the Fallback Payer.
		expect((await bob.page(`/run?name=${name}`)).body).toContain("Paid by the scripted-sub (subscription) subscription of @alice, the backup subscription.");
		type MySpend = { mine: { total: { totalTokens: number } } };
		expect((await alice.json<MySpend>("/spend?month=2026-11")).mine.total.totalTokens).toBe(tokens);
		expect((await bob.json<MySpend>("/spend?month=2026-11")).mine.total.totalTokens).toBe(0);
	});

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("is in the Steward comment of a session that a Member with no sign-in starts", async () => {
		const open = await startPayer({ review: { trigger: "manual" }, steward: { mode: "manual" } }, noSpend);
		await open.connectPersonalSignIn("alice", "scripted-sub");
		const pr = await open.forge.addGitPullRequest({ repo: "acme/app", number: 41 }, { base: { "src/sum.ts": BASE }, head: { "src/sum.ts": BROKEN } });

		await open.sendComment(pr, "@open-ship steward", { author: "bob" });
		const comments = await commentLike(open, 41, /waits for/);

		expect(comments.find((c) => c.includes("waits for"))).toContain("Paid by @alice (scripted-sub subscription, Fallback Payer)");
		expect(comments.join("\n")).not.toContain("Spend limit");
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("is beside each Classifier answer in the Approvals Check of a pull request that a bot opened", async () => {
		const open = await startPayer({ review: { trigger: "manual" } }, noSpend);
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
		await open.connectPersonalSignIn("alice", "scripted-sub");
		open.subscription.reply(classificationMessage({ risk: "low" }));
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 42, author: "renovate[bot]", authorType: "Bot" });

		await open.sendPullRequest("opened", pr);
		// A bot is no person, so the one seat waits for a human review.
		const check = await open.approvalsCheck(pr, "Waiting on human review from any person (0/1)");

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(check.output?.summary).toContain("`repo/change_risk`: risk = low · Paid by @alice (scripted-sub subscription, Fallback Payer)");
	});
});

describe.each(RUNTIMES)("fallback: payer on My AI subscription (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("tells a Member with no sign-in that the Fallback Payer pays, and tells the Fallback Payer what their sign-in pays for", async () => {
		const open = await startPayer();
		const alice = await member(open, "alice");
		const bob = await member(open, "bob");
		await connectPersonalSignIn(alice, "scripted-sub", "alice");

		const bobPage = (await bob.page("/me/sign-in")).body;
		expect(bobPage).toContain("You have not connected an AI subscription. Until you do, the backup subscription of @alice pays for the Runs that you cause.");
		expect(bobPage).not.toContain("You are the backup subscription");
		expect(await bob.json<{ fallback: string; fallbackPayer: string }>("/me/sign-in")).toMatchObject({ fallback: "payer", fallbackPayer: "alice" });

		const alicePage = (await alice.page("/me/sign-in")).body;
		expect(alicePage).toContain("You are the backup subscription of this Open Ship. Your subscription also pays for each Run that the subscription of no other Member pays for.");
		expect(alicePage).toContain(
			"Open Ship deletes your sign-in. After that, the Runs that you cause, and each Run that the subscription of no other Member pays for, do not start.",
		);
	});

	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("tells a Member whose sign-in the provider rejected that the Fallback Payer pays until they connect again", async () => {
		const open = await startPayer();
		const alice = await member(open, "alice");
		const bob = await member(open, "bob");
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.signInLifetimeMs = -1_000;
		await connectPersonalSignIn(bob, "scripted-sub", "bob");
		open.subscription.refreshError = "invalid_grant: refresh token revoked";
		await commandReview(open, 50, "bob");

		expect((await bob.page("/me/sign-in")).body).toContain("Until you do, the backup subscription of @alice pays for the Runs that you cause.");
	});

	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("tells the Fallback Payer with no sign-in that their Runs, and each Run that no other sign-in pays for, do not start", async () => {
		const open = await startPayer();
		const alice = await member(open, "alice");

		const page = (await alice.page("/me/sign-in")).body;

		expect(page).toContain("You are the backup subscription of this Open Ship. Your subscription also pays for each Run that the subscription of no other Member pays for.");
		expect(page).toContain(
			"You have not connected an AI subscription. Until you do, the Runs that you cause, and each Run that the subscription of no other Member pays for, do not start.",
		);
		expect(page).not.toContain("AI account of this Open Ship");
		expect(page).not.toContain("backup subscription of @alice");
	});

	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("tells the Fallback Payer whose sign-in the provider rejected that their Runs, and each Run that no other sign-in pays for, do not start", async () => {
		const open = await startPayer();
		const alice = await member(open, "alice");
		open.subscription.signInLifetimeMs = -1_000;
		await connectPersonalSignIn(alice, "scripted-sub", "alice");
		open.subscription.refreshError = "invalid_grant: refresh token revoked";
		await commandReview(open, 51, "bob");

		const page = (await alice.page("/me/sign-in")).body;

		expect(page).toContain("You are the backup subscription of this Open Ship.");
		expect(page).toContain(
			"The provider rejected your sign-in. Connect your subscription again. Until you do, the Runs that you cause, and each Run that the subscription of no other Member pays for, do not start.",
		);
		expect(page).not.toContain("backup subscription of @alice");
	});
});

describe.each(RUNTIMES)("fallback: payer when the Fallback Payer's sign-in does not pay (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const NO_SIGN_IN = `@alice is the Fallback Payer of this Instance and has no working Personal sign-in. @alice, connect your subscription on My AI subscription, then start the Run again: ${MY_SIGN_IN}`;

	it("does not start the Command Review of a Member with no sign-in when the Fallback Payer has none: the comment and the Check name the Fallback Payer", async () => {
		const open = await startPayer();

		const pr = await commandReview(open, 60, "bob");

		expect(open.lens.calls + open.verifier.calls + open.subscription.calls).toBe(0);
		const comments = signInComments(open, 60);
		expect(comments).toHaveLength(1);
		expect(comments[0]).toContain(NO_SIGN_IN);
		expect(comments[0]).not.toContain("@bob");
		const check = reviewCheck(open, pr);
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check.output.title).toBe("Not started: no Personal sign-in pays");
		expect(check.output.summary).toContain(NO_SIGN_IN);
		expect(check.output.summary).not.toContain("@bob");
		expect(check.output.summary).toContain("Not paid: the Fallback Payer @alice has no working Personal sign-in");
	});
});

describe.each(RUNTIMES)("fallback: payer when the Fallback Payer's sign-in has no model for a role (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("does not start the Run, and the comment and the Check name the Fallback Payer, the provider and the role", async () => {
		const open = await startPayer({ review: { trigger: "manual" } }, (c) => {
			fallbackPayer(c);
			c.model_roles.lens.personal = { "scripted-sub": "scripted-pro", "scripted-sub-b": "scripted" };
		});
		await open.connectPersonalSignIn("alice", "scripted-sub-b");

		const pr = await commandReview(open, 61, "bob");

		expect(open.lens.calls + open.verifier.calls + open.subscription.calls + open.subscriptionB.calls).toBe(0);
		const comments = signInComments(open, 61);
		expect(comments).toHaveLength(1);
		expect(comments[0]).toContain("@alice is the Fallback Payer of this Instance, and the Personal sign-in of @alice (scripted-sub-b) has no model for the verifier role.");
		expect(comments[0]).toContain(MY_SIGN_IN);
		expect(comments[0]).not.toContain("@bob");
		const check = reviewCheck(open, pr);
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral" });
		expect(check.output.title).toBe("Not started: no Personal sign-in pays");
		expect(check.output.summary).toContain("has no model for the verifier role");
		expect(check.output.summary).toContain("Not paid: the Personal sign-in of the Fallback Payer @alice has no model for the verifier role");
	});
});

describe.each(RUNTIMES)("fallback: payer when the provider rejects the Fallback Payer's sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("ends the Run with one comment that names the Fallback Payer, and later Runs that need the Fallback Payer do not start until they connect again", async () => {
		const open = await startPayer();
		open.subscription.signInLifetimeMs = -1_000;
		await open.connectPersonalSignIn("alice", "scripted-sub");
		open.subscription.refreshError = "invalid_grant: refresh token revoked";

		const rejected = await commandReview(open, 62, "bob");

		expect(open.subscription.accessTokens).toEqual([]);
		const comments = signInComments(open, 62);
		expect(comments).toHaveLength(1);
		expect(comments[0]).toContain("scripted-sub rejected the Personal sign-in of @alice, so this Run ended. @alice, connect your subscription again on My AI subscription");
		expect(comments[0]).not.toContain("@bob");
		expect(reviewCheck(open, rejected)).toMatchObject({ conclusion: "neutral", output: { title: "Stopped: Personal sign-in rejected" } });
		// The dashboard is not on the Instance program yet: ticket 08 moves it.
		if (runtime === "old") {
			const alice = await member(open, "alice");
			expect((await alice.json<MySignIn>("/me/sign-in")).signIn).toMatchObject({ provider: "scripted-sub", state: "needs-reconnect" });
			expect((await alice.page("/me/sign-in")).body).toContain("Needs reconnect");
		}
		const refreshes = open.subscription.refreshes;

		const next = await commandReview(open, 63, "bob");

		expect(open.subscription.refreshes).toBe(refreshes);
		expect(open.subscription.calls).toBe(0);
		expect(signInComments(open, 63)[0]).toContain("@alice is the Fallback Payer of this Instance and has no working Personal sign-in.");
		expect(reviewCheck(open, next).output.title).toBe("Not started: no Personal sign-in pays");

		open.subscription.refreshError = undefined;
		open.subscription.signInLifetimeMs = 3_600_000;
		await open.connectPersonalSignIn("alice", "scripted-sub", "alice-again");
		const paid = await commandReview(open, 64, "bob");

		expect(new Set(open.subscription.accessTokens)).toEqual(new Set(["access-alice-again"]));
		expect(reviewCheck(open, paid).output.summary).toContain("Paid by @alice (scripted-sub subscription, Fallback Payer)");
	});
});

describe.each(RUNTIMES)("fallback: payer when the Fallback Payer has no sign-in, for the Steward and the Classifiers (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const POLICY = {
		version: 1,
		mode: "enforce",
		rules: [{ purpose: "Code changes", paths: ["**"], verdict: { open_ship: "comments", seats: 2 }, override: [{ if: "repo/change_risk <= medium", verdict: { seats: 1 } }] }],
	};
	const CLASSIFIER = {
		version: 1,
		description: "How risky is this change to ship?",
		model: "classifier",
		prompt: "Rate how risky this change is to ship.",
		outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
	};

	// The Steward is not on the Instance program yet: ticket 06 moves it.
	it.skipIf(runtime === "alchemy")("does not start a Steward session of a Member with no sign-in: one comment that names the Fallback Payer, and no round", async () => {
		const open = await startPayer({ review: { trigger: "manual" }, steward: { mode: "manual" } }, everyRole);
		const pr = await open.forge.addGitPullRequest(
			{ repo: "acme/app", number: 65, author: "carol" },
			{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
		);
		open.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "FAIL test/sum.test.ts > sum of no values" });

		await open.sendLabel("labeled", pr, "open-ship-steward", { author: "bob" });
		const comments = await commentLike(open, 65, /Open Ship Steward\*\* did not start/);

		expect(open.steward.calls + open.subscription.calls).toBe(0);
		const steward = comments.filter((c) => c.includes("Open Ship Steward"));
		expect(steward).toHaveLength(1);
		expect(steward[0]).toContain(
			`**Open Ship Steward** did not start: @alice is the Fallback Payer of this Instance and has no working Personal sign-in. @alice, connect your subscription on My AI subscription, then start the Run again: ${MY_SIGN_IN}`,
		);
		expect(steward[0]).not.toContain("@bob");
		expect(open.forge.pushes).toEqual([]);
	});

	// The Approvals Check is not on the Instance program yet: ticket 05 moves it.
	it.skipIf(runtime === "alchemy")("does not start a Classifier run on a pull request that a bot opened: one comment that names the Fallback Payer, and the Classifier shows error", async () => {
		const open = await startPayer({ review: { trigger: "manual" } }, everyRole);
		open.forge.setPolicy("acme/app", POLICY);
		open.forge.setClassifier("acme/app", "change_risk", CLASSIFIER);
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 66, author: "renovate[bot]", authorType: "Bot" });

		await open.sendPullRequest("opened", pr);
		const comments = await commentLike(open, 66, /Classifier run/);
		const check = await open.approvalsCheck(pr);

		expect(open.classifier.calls + open.subscription.calls).toBe(0);
		const stopped = comments.filter((c) => c.includes("Classifier run"));
		expect(stopped).toHaveLength(1);
		expect(stopped[0]).toContain("**Open Ship** did not start a Classifier run: @alice is the Fallback Payer of this Instance and has no working Personal sign-in.");
		expect(check.output?.summary).toContain("`repo/change_risk`: no result (error): @alice is the Fallback Payer of this Instance and has no working Personal sign-in.");
	});
});

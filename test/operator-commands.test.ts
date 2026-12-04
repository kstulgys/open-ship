import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Browser, connectPersonalSignIn, DASHBOARD_ENV, type MySignIn, signIn, withDashboard } from "./harness/dashboard.ts";
import { type ConfigObject, type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };
const ENV = { ...DASHBOARD_ENV, ...SIGN_IN_KEY };

/** Personal sign-ins on: the lens role takes `scripted-pro` on a `scripted-sub` sign-in, the verifier `scripted` on `scripted-sub-b`. */
function personalSignIns(c: ConfigObject): void {
	withDashboard(c);
	c.personal_sign_ins = {};
	c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
	c.model_roles.verifier.personal = { "scripted-sub-b": "scripted" };
}

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

async function start(config: (c: ConfigObject) => void = personalSignIns): Promise<TestInstance> {
	instance = await startOn({ config, env: ENV });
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
async function commandReview(open: TestInstance, number: number, login: string): Promise<void> {
	const pr = open.forge.addPullRequest({ repo: "acme/app", number });
	await open.sendComment(pr, "@open-ship review", { author: login });
	await open.reviewCompleted(pr);
}

describe.each(RUNTIMES)("open-ship personal-sign-ins list (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("shows each Member's provider, connection time and state, and no token", async () => {
		const open = await start();
		const alice = await connectPersonalSignIn(await member(open, "alice"), "scripted-sub", "alice-code");
		const bob = await connectPersonalSignIn(await member(open, "bob"), "scripted-sub-b", "bob-code");

		const run = await open.personalSignIns();

		expect(run.code).toBe(0);
		const lines = run.stdout.trim().split("\n");
		expect(lines).toHaveLength(3);
		expect(lines[0]).toMatch(/^Login\s+Provider\s+Connected\s+State$/);
		expect(lines[1]).toMatch(new RegExp(`^alice\\s+scripted-sub\\s+${alice.done.signIn!.connectedAt}\\s+working$`));
		expect(lines[2]).toMatch(new RegExp(`^bob\\s+scripted-sub-b\\s+${bob.done.signIn!.connectedAt}\\s+working$`));
		for (const secret of ["alice-code", "bob-code"]) expect(run.stdout + run.stderr).not.toContain(secret);
	});
});

describe.each(RUNTIMES)("open-ship personal-sign-ins remove (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("deletes the Member's sign-in: the next Run of that Member uses the Instance Credential", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		await connectPersonalSignIn(browser, "scripted-sub", "alice");
		await commandReview(open, 1, "alice");
		expect(open.subscription.accessTokens).toEqual(["access-alice"]);

		const run = await open.removePersonalSignIn("Alice");

		expect(run).toEqual({ code: 0, stdout: "Removed the Personal sign-in of alice.\n", stderr: "" });
		expect((await open.personalSignIns()).stdout).not.toContain("alice");
		expect((await browser.json<MySignIn>("/me/sign-in")).signIn).toBeNull();
		await commandReview(open, 2, "alice");
		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(open.lens.calls).toBe(1);
	});

	it("exits 1 with a message for a login with no Personal sign-in", async () => {
		const open = await start();
		await connectPersonalSignIn(await member(open, "alice"), "scripted-sub", "alice");

		const run = await open.removePersonalSignIn("carol");

		expect(run).toEqual({ code: 1, stdout: "", stderr: "No Personal sign-in for carol.\n" });
		expect((await open.personalSignIns()).stdout).toMatch(/^alice\s+scripted-sub\s/m);
	});
});

describe.each(RUNTIMES)("open-ship check-config (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("prints the Personal sign-in settings and each role's model for each provider, with no call on a Personal sign-in", async () => {
		const open = await start();
		await connectPersonalSignIn(await member(open, "alice"), "scripted-sub", "alice");

		const run = await open.checkConfigOutput();

		expect(run.code).toBe(0);
		expect(run.stdout).toContain("Credential scripted (api_key) on scripted-lens/scripted: working\n");
		expect(run.stdout).toContain("Personal sign-ins: on, fallback: instance\n");
		expect(run.stdout).toContain("Model role lens on a Personal sign-in of scripted-sub: scripted-sub/scripted-pro\n");
		expect(run.stdout).toContain("Model role verifier on a Personal sign-in of scripted-sub-b: scripted-sub-b/scripted\n");
		expect(run.stdout).toContain("Model role steward has no personal map: on a Personal sign-in, its calls use the Instance Credential\n");
		expect(open.subscription.calls + open.subscriptionB.calls).toBe(0);
	});

	it("says that a role with no personal map stops the Runs on a Personal sign-in under fallback: none", async () => {
		const open = await start((c) => {
			withDashboard(c);
			c.personal_sign_ins = { fallback: "none" };
			c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
		});

		const run = await open.checkConfigOutput();

		expect(run.stdout).toContain("Personal sign-ins: on, fallback: none\n");
		expect(run.stdout).toContain("Model role steward has no personal map: a Run on a Personal sign-in that needs it does not start\n");
		expect(run.stdout).not.toContain("Instance Credential");
	});

	it("makes no test call on a Credential under fallback: none, and exits 0", async () => {
		const open = await start((c) => {
			withDashboard(c);
			c.personal_sign_ins = { fallback: "none" };
			c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
		});

		const run = await open.checkConfigOutput();

		expect(run.code).toBe(0);
		expect(run.stdout).toContain("Credential scripted (api_key): not tested, fallback: none, so it pays for nothing\n");
		expect(run.stdout).not.toContain("failing");
		expect(open.lens.calls).toBe(0);
	});

	it("names fallback: payer on a Credential that it does not test", async () => {
		const open = await start((c) => {
			withDashboard(c);
			c.personal_sign_ins = { fallback: "payer", fallback_payer: "alice" };
			c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
		});

		const run = await open.checkConfigOutput();

		expect(run.code).toBe(0);
		expect(run.stdout).toContain("Credential scripted (api_key): not tested, fallback: payer, so it pays for nothing\n");
		expect(open.lens.calls).toBe(0);
	});

	it("says that Personal sign-ins are off, and prints no personal map then", async () => {
		const open = await start((c) => {
			withDashboard(c);
			c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
		});

		const run = await open.checkConfigOutput();

		expect(run.code).toBe(0);
		expect(run.stdout).toContain("Personal sign-ins: off\n");
		expect(run.stdout).not.toContain("Model role lens on a Personal sign-in");
	});
});

import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Browser, DASHBOARD_ENV, type MySignIn, mySignInWrite, signIn, startConnect, waitForMySignIn, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ConfigObject, type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const ENV = { ...DASHBOARD_ENV, OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };

/** Personal sign-ins on. The lens role takes `scripted-pro` on a `scripted-sub` sign-in, `scripted` on a `scripted-sub-b` one. */
function personalSignIns(c: ConfigObject): void {
	withDashboard(c);
	c.personal_sign_ins = {};
	c.model_roles.lens.personal = { "scripted-sub": "scripted-pro", "scripted-sub-b": "scripted" };
}

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

/** An Instance whose two scripted subscriptions sign in with device codes. */
async function start(): Promise<TestInstance> {
	instance = await startOn({ config: personalSignIns, env: ENV });
	instance.subscription.signInFlow = "device-code";
	instance.subscriptionB.signInFlow = "device-code";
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

const connected = (page: MySignIn) => page.flow === null && page.signIn !== null;

describe.each(RUNTIMES)("My AI subscription with a device code (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("shows the device code and the URL while the flow waits, then the state working", async () => {
		const open = await start();
		const browser = await member(open, "alice");

		const started = await startConnect(browser, "scripted-sub");

		expect(started.status).toBe(303);
		expect(started.page.flow).toMatchObject({
			provider: "scripted-sub",
			status: "waiting",
			deviceCode: { userCode: "CODE-1", verificationUri: "https://login.example/scripted-sub/device" },
		});
		expect(started.page.signIn).toBeNull();
		const html = (await browser.page("/me/sign-in")).body;
		expect(html).toContain("CODE-1");
		expect(html).toContain('href="https://login.example/scripted-sub/device"');
		// The flow waits for the provider: the page reloads, offers Cancel, and offers no second connect.
		expect(html).toContain('<meta http-equiv="refresh" content="3">');
		expect(html).toContain("Cancel</button>");
		expect(html).not.toContain('action="/me/sign-in/connect"');

		open.subscription.approveDevice("alice");
		const done = await waitForMySignIn(browser, connected);

		expect(done.signIn).toMatchObject({ provider: "scripted-sub", state: "working" });
		expect((await browser.page("/me/sign-in")).body).toContain(">Connected<");
		await commandReview(open, 1, "alice");
		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
	});

	it("refuses a second connect while a flow is open, and cancel ends the open flow", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		await startConnect(browser, "scripted-sub");

		const second = await startConnect(browser, "scripted-sub-b");

		expect(second.status).toBe(409);
		expect(second.body).toBe("A sign-in to scripted-sub is in progress. Finish it or cancel it first.");
		expect(second.page.flow).toMatchObject({ provider: "scripted-sub", deviceCode: { userCode: "CODE-1" } });
		expect(open.subscriptionB.devicesWaiting).toBe(0);

		expect((await mySignInWrite(browser, "cancel")).status).toBe(303);

		const page = await browser.json<MySignIn>("/me/sign-in");
		expect(page.flow).toBeNull();
		expect(page.signIn).toBeNull();
		expect(open.subscription.devicesWaiting).toBe(0);
		expect(await mySignInWrite(browser, "cancel")).toEqual({ status: 409, body: "No sign-in is in progress." });
		const again = await startConnect(browser, "scripted-sub-b");
		expect(again.page.flow).toMatchObject({ provider: "scripted-sub-b", status: "waiting", deviceCode: { userCode: "CODE-1" } });
	});

	it("cancels a flow that waits more than 15 minutes, and the page says so", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		await startConnect(browser, "scripted-sub");

		open.clock.advance(15 * 60_000 - 1_000);
		expect((await browser.json<MySignIn>("/me/sign-in")).flow).toMatchObject({ status: "waiting" });
		open.clock.advance(1_001);

		const page = await waitForMySignIn(browser, (p) => p.flow?.status === "failed");
		expect(page.flow?.error).toBe("The sign-in waited more than 15 minutes, so Open Ship cancelled it. Start it again.");
		expect(page.signIn).toBeNull();
		expect(open.subscription.devicesWaiting).toBe(0);
		expect((await browser.page("/me/sign-in")).body).toContain("The sign-in waited more than 15 minutes");
		const again = await startConnect(browser, "scripted-sub");
		expect(again.status).toBe(303);
		expect(again.page.flow).toMatchObject({ status: "waiting", deviceCode: { userCode: "CODE-2" } });
	});

	it("shows the error when the provider refuses the device code", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		await startConnect(browser, "scripted-sub");

		open.subscription.denyDevice("Device flow failed: access_denied");

		const page = await waitForMySignIn(browser, (p) => p.flow?.status === "failed");
		expect(page.flow?.error).toBe("Device flow failed: access_denied");
		expect(page.signIn).toBeNull();
		const html = (await browser.page("/me/sign-in")).body;
		expect(html).toContain("The sign-in failed");
		expect(html).toContain("Device flow failed: access_denied");
		expect(html).toContain("Close</button>");
		expect(html).toContain('action="/me/sign-in/connect"');
	});

	it("sends the same device ID of the Instance at each connect, also after a restart", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		await startConnect(browser, "scripted-sub");
		open.subscription.approveDevice("alice");
		await waitForMySignIn(browser, connected);

		await open.restart();
		await startConnect(browser, "scripted-sub-b");
		open.subscriptionB.approveDevice("alice-b");
		await waitForMySignIn(browser, (p) => connected(p) && p.signIn?.provider === "scripted-sub-b");

		const [first, second, ...rest] = [...open.subscription.deviceIds, ...open.subscriptionB.deviceIds];
		expect(rest).toEqual([]);
		expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(second).toBe(first);
		// The old runtime keeps the ID in a file of the data folder, the Instance program in the Instance aggregate.
		expect(existsSync(join(open.dataDir, "device-id"))).toBe(currentRuntime === "old");
	});

	it("drops an open flow at a restart, and the Member can start again", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		await startConnect(browser, "scripted-sub");

		await open.restart();

		expect(open.subscription.devicesWaiting).toBe(0);
		const page = await browser.json<MySignIn>("/me/sign-in");
		expect(page.flow).toBeNull();
		expect(page.signIn).toBeNull();
		const again = await startConnect(browser, "scripted-sub");
		expect(again.status).toBe(303);
		expect(again.page.flow).toMatchObject({ status: "waiting", deviceCode: { userCode: "CODE-2" } });
		open.subscription.approveDevice("alice");
		expect((await waitForMySignIn(browser, connected)).signIn).toMatchObject({ provider: "scripted-sub", state: "working" });
	});
});

describe.each(RUNTIMES)("Replace and disconnect a Personal sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("replaces the earlier sign-in with a new provider: the next Command Review uses the new sign-in", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		await startConnect(browser, "scripted-sub");
		open.subscription.approveDevice("alice-a");
		await waitForMySignIn(browser, connected);

		await startConnect(browser, "scripted-sub-b");
		open.subscriptionB.approveDevice("alice-b");
		const page = await waitForMySignIn(browser, (p) => connected(p) && p.signIn?.provider === "scripted-sub-b");

		expect(page.signIn).toMatchObject({ provider: "scripted-sub-b", state: "working" });
		await commandReview(open, 2, "alice");
		expect(open.subscriptionB.accessTokens).toEqual(["access-alice-b"]);
		expect(open.subscriptionB.modelIds).toEqual(["scripted"]);
		expect(open.subscription.accessTokens).toEqual([]);
		expect(open.lens.calls).toBe(0);
	});

	it("cancels the Member's open flow at disconnect, so the flow cannot bring a sign-in back", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		await startConnect(browser, "scripted-sub");
		open.subscription.approveDevice("alice");
		await waitForMySignIn(browser, connected);
		await startConnect(browser, "scripted-sub-b");
		expect(open.subscriptionB.devicesWaiting).toBe(1);

		expect((await mySignInWrite(browser, "disconnect")).status).toBe(303);

		const page = await browser.json<MySignIn>("/me/sign-in");
		expect(page.flow).toBeNull();
		expect(page.signIn).toBeNull();
		expect(open.subscriptionB.devicesWaiting).toBe(0);
	});

	it("deletes the Member's file at disconnect: the next Command Review uses the Instance Credential", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		await startConnect(browser, "scripted-sub");
		open.subscription.approveDevice("alice");
		await waitForMySignIn(browser, connected);
		// The old runtime keeps the sign-in in a file of the data folder, the Instance program in the Instance aggregate.
		const file = join(open.dataDir, "personal-sign-ins", "alice.enc");
		if (currentRuntime === "old") expect(existsSync(file)).toBe(true);
		expect((await open.personalSignIns()).stdout).toContain("alice");
		expect((await browser.post("/me/sign-in/disconnect", {})).status).toBe(403);

		expect((await mySignInWrite(browser, "disconnect")).status).toBe(303);

		expect(existsSync(file)).toBe(false);
		expect((await open.personalSignIns()).stdout).toBe("No Member has a Personal sign-in.\n");
		expect((await browser.json<MySignIn>("/me/sign-in")).signIn).toBeNull();
		expect(await mySignInWrite(browser, "disconnect")).toEqual({ status: 409, body: "You have no Personal sign-in." });
		await commandReview(open, 3, "alice");
		expect(open.lens.calls).toBe(1);
		expect(open.subscription.accessTokens).toEqual([]);
	});
});

describe.each(RUNTIMES)("A Personal sign-in that the Member replaces or disconnects (%s runtime)", (runtime) => {
	let open: TestInstance;
	beforeEach(async () => {
		open = instance = await TestInstance.start({ config: personalSignIns, env: ENV, runtime });
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
	});

	it("pays the next Command Review with the new sign-in after the Member connects another provider", async () => {
		await open.connectPersonalSignIn("alice", "scripted-sub", "alice-a");
		await open.connectPersonalSignIn("alice", "scripted-sub-b", "alice-b");

		await commandReview(open, 4, "alice");

		expect(open.subscriptionB.accessTokens).toEqual(["access-alice-b"]);
		expect(open.subscriptionB.modelIds).toEqual(["scripted"]);
		expect(open.subscription.accessTokens).toEqual([]);
		expect(open.lens.calls).toBe(0);
	});

	it("pays the next Command Review with the Instance Credential after the Member disconnects", async () => {
		await open.connectPersonalSignIn("alice", "scripted-sub");

		expect(await open.disconnectPersonalSignIn("alice")).toBe(true);
		await commandReview(open, 5, "alice");

		expect(open.lens.calls).toBe(1);
		expect(open.subscription.accessTokens).toEqual([]);
		expect(await open.disconnectPersonalSignIn("alice")).toBe(false);
	});
});

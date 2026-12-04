import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Browser, connectPersonalSignIn, DASHBOARD_ENV, type MySignIn, signIn, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { candidateOf, verdictMessage } from "./harness/scripted-models.ts";
import { type ConfigObject, RUNTIMES, type Runtime, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});


const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };
const ENV = { ...DASHBOARD_ENV, ...SIGN_IN_KEY };

/**
 * Personal sign-ins on, with the fallback to the Instance Credential. The lens role takes `scripted-pro` on a
 * `scripted-sub` sign-in, and the verifier role `scripted` on a `scripted-sub-b` sign-in.
 */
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
async function commandReview(open: TestInstance, number: number, login: string): Promise<FakePullRequest> {
	const pr = open.forge.addPullRequest({ repo: "acme/app", number });
	await open.sendComment(pr, "@open-ship review", { author: login });
	await open.reviewCompleted(pr);
	return pr;
}

describe("My AI subscription", () => {
	it("connects a subscription with a pasted code and shows the provider, the connection time and the state", async () => {
		const open = await start();
		const browser = await member(open, "alice");
		const before = Date.now();

		const { waiting, done } = await connectPersonalSignIn(browser, "scripted-sub", "alice");

		expect(waiting.flow).toMatchObject({ provider: "scripted-sub", authUrl: "https://login.example/scripted-sub", prompt: {} });
		expect(done.flow).toBeNull();
		expect(done.signIn).toMatchObject({ provider: "scripted-sub", state: "working" });
		const connectedAt = Date.parse(done.signIn!.connectedAt);
		expect(connectedAt).toBeGreaterThanOrEqual(before);
		expect(connectedAt).toBeLessThanOrEqual(Date.now());
		const page = await browser.page("/me/sign-in");
		expect(page.status).toBe(200);
		expect(page.body).toContain("<title>My AI subscription · Open Ship</title>");
		expect(page.body).toContain(">Connected<");
		expect(page.body).not.toContain("Not connected");
		expect(page.body).toContain(done.providers.find((p) => p.id === "scripted-sub")!.name);
		expect(page.body).toContain(`datetime="${done.signIn!.connectedAt}"`);
		expect(page.body).toContain("Your subscription pays for the Runs that you cause.");
		expect(page.body).toContain("Open Ship deletes your sign-in. After that, the AI account of this Open Ship pays for the Runs that you cause.");
	});

	it("states the consent to pay, the terms risk and that the Operator can decrypt, and offers only mapped providers", async () => {
		const open = await start();
		const browser = await member(open, "alice");

		const page = await browser.page("/me/sign-in");
		expect(page.body).toContain("Not connected");
		expect(page.body).toContain("You have not connected an AI subscription. Until you do, the AI account of this Open Ship pays for the Runs that you cause.");
		expect(page.body).toContain("terms of your provider");
		expect(page.body).toContain("The person who runs this Open Ship can decrypt your sign-in.");
		expect((await browser.page("/")).body).toContain('href="/me/sign-in"');
		const data = await browser.json<MySignIn>("/me/sign-in");
		for (const provider of data.providers) expect(page.body).toContain(`Connect ${provider.name}</button>`);
		expect(data.providers.map((p) => p.id)).toEqual(["scripted-sub", "scripted-sub-b"]);
		expect(data.signIn).toBeNull();
		const unmapped = await browser.post("/me/sign-in/connect", { csrf: data.csrf, provider: "scripted-lens" });
		expect(unmapped.status).toBe(400);
		expect((await browser.json<MySignIn>("/me/sign-in")).flow).toBeNull();
	});

	it("refuses a connect or an answer without a session or a valid CSRF token; other writes answer 405", async () => {
		const open = await start();
		const alice = await member(open, "alice");
		const bob = await member(open, "bob");
		const aliceToken = (await alice.json<MySignIn>("/me/sign-in")).csrf;
		const bobToken = (await bob.json<MySignIn>("/me/sign-in")).csrf;
		const anonymous = await fetch(new URL("/me/sign-in/connect", open.url), {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ csrf: aliceToken, provider: "scripted-sub" }).toString(),
			redirect: "manual",
		});
		expect(anonymous.status).toBe(403);
		expect((await alice.post("/me/sign-in/connect", { provider: "scripted-sub" })).status).toBe(403);
		expect((await alice.post("/me/sign-in/connect", { csrf: bobToken, provider: "scripted-sub" })).status).toBe(403);
		expect((await alice.json<MySignIn>("/me/sign-in")).flow).toBeNull();

		expect((await alice.post("/me/sign-in/connect", { csrf: aliceToken, provider: "scripted-sub" })).status).toBe(303);
		expect((await alice.post("/me/sign-in/answer", { code: "alice" })).status).toBe(403);
		expect((await alice.post("/me/sign-in/answer", { csrf: bobToken, code: "alice" })).status).toBe(403);
		expect((await bob.post("/me/sign-in/answer", { csrf: bobToken, code: "bob" })).status).toBe(409);
		const page = await alice.json<MySignIn>("/me/sign-in");
		expect(page.flow?.prompt).toBeDefined();
		expect(page.signIn).toBeNull();

		for (const path of ["/", "/me/sign-in", "/spend", "/me/sign-in/other"]) {
			expect((await alice.post(path, { csrf: aliceToken })).status).toBe(405);
		}
		for (const method of ["PUT", "PATCH", "DELETE"]) {
			expect((await alice.request("/me/sign-in/connect", { method })).status).toBe(405);
		}
	});
});

describe.each(RUNTIMES)("Command Review on a Personal sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("calls the model of the personal map on the commenter's sign-in", async () => {
		const open = await start();
		await open.connectPersonalSignIn("alice", "scripted-sub");

		await commandReview(open, 1, "alice");

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(open.subscription.modelIds).toEqual(["scripted-pro"]);
		expect(open.lens.calls).toBe(0);
		expect(open.forge.checks("acme/app")).toMatchObject([{ name: "Open Ship Review", status: "completed" }]);
	});

	it("uses the Instance Credential for a Member with no Personal sign-in", async () => {
		const open = await start();
		await open.connectPersonalSignIn("alice", "scripted-sub");

		await commandReview(open, 2, "bob");

		expect(open.lens.calls).toBe(1);
		expect(open.subscription.accessTokens).toEqual([]);
	});

	it("uses the Instance Credential for a role with no model for the provider of the sign-in", async () => {
		const open = await start();
		await open.connectPersonalSignIn("alice", "scripted-sub-b", "alice-b");
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		open.subscriptionB.fallback((context) => verdictMessage(candidateOf(context), "confirmed"));

		await commandReview(open, 3, "alice");

		expect(open.lens.calls).toBe(1);
		expect(open.subscription.accessTokens).toEqual([]);
		expect(open.verifier.calls).toBe(0);
		expect(open.subscriptionB.accessTokens).toEqual(["access-alice-b"]);
		expect(open.forge.reviews("acme/app", 3)[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	});

	it("keeps each Member's sign-in in a separate file, with no token or pasted code in plain text", async () => {
		const open = await start();
		await open.connectPersonalSignIn("alice", "scripted-sub", "alice-pasted");
		await open.connectPersonalSignIn("bob", "scripted-sub", "bob-pasted");

		await commandReview(open, 4, "alice");
		await commandReview(open, 5, "bob");

		expect(open.subscription.accessTokens).toEqual(["access-alice-pasted", "access-bob-pasted"]);
		// The Instance program seals each sign-in into the Instance aggregate, not into a file of the data folder.
		if (runtime === "alchemy") return;
		const files = (await readdir(open.dataDir, { recursive: true })).map(String);
		expect(files.filter((f) => f.startsWith("personal-sign-ins/")).sort()).toEqual([
			"personal-sign-ins/alice.enc",
			"personal-sign-ins/bob.enc",
		]);
		for (const name of files) {
			const bytes = await readFile(join(open.dataDir, name)).catch(() => Buffer.alloc(0));
			for (const secret of ["alice-pasted", "bob-pasted"]) expect(bytes.includes(secret), `${name} holds ${secret}`).toBe(false);
		}
	});

	// The in-memory hosts keep nothing across a restart, and this case boots the Instance again in the middle of a model call.
	it.skipIf(runtime === "alchemy")("keeps the Payer across a restart: the calls after the restart use the same sign-in", async () => {
		const open = await start((c) => {
			personalSignIns(c);
			c.model_roles.verifier.personal = { "scripted-sub": "scripted" };
		});
		await open.connectPersonalSignIn("alice", "scripted-sub");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 6 });
		const held = open.subscription.hold();
		await open.sendComment(pr, "@open-ship review", { author: "alice" });
		await held.reached;

		await open.stop();
		open.subscription.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		open.subscription.fallback((context) => verdictMessage(candidateOf(context), "confirmed"));
		await open.boot();
		await open.reviewCompleted(pr);

		// The held Lens call, the Lens call again after the restart, then the verifier that started after it.
		expect(open.subscription.accessTokens).toEqual(["access-alice", "access-alice", "access-alice"]);
		expect(open.subscription.modelIds).toEqual(["scripted-pro", "scripted-pro", "scripted"]);
		expect(open.lens.calls + open.verifier.calls).toBe(0);
		expect(open.forge.reviews("acme/app", 6)[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	});
});

describe.each(RUNTIMES)("Personal sign-ins in the Instance config (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	// The dashboard is not on the Instance program yet: ticket 08 moves it.
	it.skipIf(runtime === "alchemy")("are off without personal_sign_ins: the dashboard has no My AI subscription page", async () => {
		const open = await start(withDashboard);
		const browser = await member(open, "alice");

		expect((await browser.page("/me/sign-in")).status).toBe(404);
		expect((await browser.post("/me/sign-in/connect", { provider: "scripted-sub" })).status).toBe(405);
		expect((await browser.page("/")).body).not.toContain('href="/me/sign-in"');
	});

	it("refuse to boot without the dashboard", async () => {
		await expect(
			startOn({
				config: (c) => {
					c.personal_sign_ins = {};
				},
				env: SIGN_IN_KEY,
			}),
		).rejects.toThrow("personal_sign_ins: needs the dashboard block");
	});

	it("refuse to boot without the sign-in key and name the missing variable", async () => {
		await expect(startOn({ config: personalSignIns, env: DASHBOARD_ENV })).rejects.toThrow(
			"sign_in_key_env: the environment variable OPEN_SHIP_SIGN_IN_KEY is not set",
		);
	});

	it("refuse to boot with an unknown provider or model in a personal map, or a provider with no server sign-in", async () => {
		const boot = startOn({
			config: (c) => {
				personalSignIns(c);
				c.model_roles.lens.personal = { nowhere: "x", "scripted-sub": "no-such-model", "scripted-lens": "scripted", openai: "gpt-4" };
			},
			env: ENV,
		});
		const error = await boot.then(
			() => undefined,
			(e: Error) => e,
		);
		expect(error?.message).toContain("model_roles.lens.personal.nowhere: unknown provider nowhere");
		expect(error?.message).toContain("model_roles.lens.personal.scripted-sub: provider scripted-sub has no model no-such-model");
		expect(error?.message).toContain("model_roles.lens.personal.scripted-lens: provider scripted-lens has no device-code or paste-code sign-in");
		expect(error?.message).toContain("model_roles.lens.personal.openai: provider openai has no device-code or paste-code sign-in");
	});
});

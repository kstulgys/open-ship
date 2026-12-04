import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	Browser,
	connectPersonalSignIn,
	DASHBOARD_ENV,
	type MySignIn,
	mySignInWrite,
	PROXY_ENV,
	proxyBrowser,
	proxySignInHeader,
	withDashboard,
	withProxySignIn,
} from "./harness/dashboard.ts";
import { PROXY_CSRF_SECONDS } from "../src/dashboard/proxy-sign-in.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

async function startProxied(): Promise<TestInstance> {
	instance = await startOn({ config: withProxySignIn, env: PROXY_ENV });
	return instance;
}

describe.each(RUNTIMES)("trusted proxy sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("reads the Runs and the Spend as the login that the signed header names", async () => {
		const open = await startProxied();
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 1 });
		await open.sendComment(pr, "@open-ship review");
		await open.reviewCompleted(pr);

		const alice = proxyBrowser(open, "alice");
		const runs = await alice.json("/");
		expect(runs.user).toBe("alice");
		expect(runs.runs.map((r: { name: string }) => r.name)).toEqual([open.reviewRunName(pr)]);
		expect((await alice.json("/spend")).repos.map((r: { repo: string }) => r.repo)).toEqual(["acme/app"]);
		const home = await alice.page("/");
		expect(home.status).toBe(200);
		expect(home.body).toContain("alice");
	});
	it("refuses a request whose sign-in header is missing, signed with another secret, or out of date", async () => {
		const open = await startProxied();
		const status = async (headers: Record<string, string>, accept = "application/json") =>
			(await fetch(new URL("/", open.url), { headers: { ...headers, accept }, redirect: "manual" })).status;

		expect(await status({})).toBe(401);
		expect(await status({}, "text/html")).toBe(401);
		expect(await status(proxySignInHeader("alice", open.clock.now(), "another-secret"))).toBe(401);
		expect(await status(proxySignInHeader("alice", open.clock.now() - 61_000))).toBe(401);
		expect(await status(proxySignInHeader("alice", open.clock.now() + 61_000))).toBe(401);
		const forged = proxySignInHeader("alice", open.clock.now())["x-open-ship-sign-in"]!.replace("alice:", "bob:");
		expect(await status({ "x-open-ship-sign-in": forged })).toBe(401);
		expect(await status(proxySignInHeader("alice", open.clock.now() - 59_000))).toBe(200);

		const signed = proxySignInHeader("alice", open.clock.now());
		open.clock.advance(61_000);
		expect(await status(signed)).toBe(401);
	});

	it("does not serve the GitHub sign-in routes and has no sign-out link", async () => {
		const open = await startProxied();
		const alice = proxyBrowser(open, "alice");
		for (const path of ["/auth/login", "/auth/callback?code=x&state=x", "/auth/logout"]) {
			expect((await alice.page(path)).status, path).toBe(404);
			expect((await fetch(new URL(path, open.url), { redirect: "manual" })).status, path).toBe(401);
		}
		expect((await alice.page("/")).body).not.toContain("/auth/logout");
	});

	it("opens the live view of a Run only with a valid sign-in header", async () => {
		const open = await startProxied();
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 2 });
		await open.sendComment(pr, "@open-ship review");
		await open.reviewCompleted(pr);

		const live = await proxyBrowser(open, "alice").live(open.reviewRunName(pr));
		expect((await live.waitFor(() => true)).run.name).toBe(open.reviewRunName(pr));
		live.close();
		await expect(new Browser(open).live(open.reviewRunName(pr))).rejects.toThrow();
		await expect(proxyBrowser(open, "alice", "another-secret").live(open.reviewRunName(pr))).rejects.toThrow();
	});
});

describe.each(RUNTIMES)("Personal sign-ins with trusted proxy sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	async function startPersonal(): Promise<TestInstance> {
		instance = await startOn({
			config: (c) => {
				withProxySignIn(c);
				c.personal_sign_ins = {};
				c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
			},
			env: { ...PROXY_ENV, OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" },
		});
		return instance;
	}

	it("connects and disconnects a Member's Personal sign-in", async () => {
		const open = await startPersonal();
		const alice = proxyBrowser(open, "alice");

		const { done } = await connectPersonalSignIn(alice, "scripted-sub", "alice");
		expect(done.signIn).toMatchObject({ provider: "scripted-sub", state: "working" });
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 3 });
		await open.sendComment(pr, "@open-ship review", { author: "alice" });
		await open.reviewCompleted(pr);
		expect(open.subscription.accessTokens).toEqual(["access-alice"]);

		expect((await mySignInWrite(alice, "disconnect")).status).toBe(303);
		expect((await alice.json<MySignIn>("/me/sign-in")).signIn).toBeNull();
	});

	it("refuses a write with no CSRF token or with the token of another Member", async () => {
		const open = await startPersonal();
		const alice = proxyBrowser(open, "alice");
		const bob = proxyBrowser(open, "bob");
		const aliceToken = (await alice.json<MySignIn>("/me/sign-in")).csrf;
		const bobToken = (await bob.json<MySignIn>("/me/sign-in")).csrf;

		expect((await alice.post("/me/sign-in/connect", { provider: "scripted-sub" })).status).toBe(403);
		expect((await alice.post("/me/sign-in/connect", { csrf: bobToken, provider: "scripted-sub" })).status).toBe(403);
		expect((await new Browser(open).post("/me/sign-in/connect", { csrf: aliceToken, provider: "scripted-sub" })).status).toBe(403);
		expect((await alice.json<MySignIn>("/me/sign-in")).flow).toBeNull();
		expect((await alice.post("/me/sign-in/connect", { csrf: aliceToken, provider: "scripted-sub" })).status).toBe(303);
	});

	it("refuses a write with a CSRF token older than its time window", async () => {
		const open = await startPersonal();
		const alice = proxyBrowser(open, "alice");
		const token = (await alice.json<MySignIn>("/me/sign-in")).csrf;

		open.clock.advance((PROXY_CSRF_SECONDS - 60) * 1000);
		expect((await alice.post("/me/sign-in/connect", { csrf: token, provider: "scripted-sub" })).status).toBe(303);
		open.clock.advance(120_000);
		expect((await alice.post("/me/sign-in/cancel", { csrf: token })).status).toBe(403);
		expect((await alice.json<MySignIn>("/me/sign-in")).flow).not.toBeNull();
		const fresh = (await alice.json<MySignIn>("/me/sign-in")).csrf;
		expect((await alice.post("/me/sign-in/cancel", { csrf: fresh })).status).toBe(303);
	});
});

describe.each(RUNTIMES)("GitHub sign-in without sign_in: proxy (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("ignores a sign-in header and sends the visitor to GitHub sign-in", async () => {
		instance = await startOn({ config: withDashboard, env: { ...DASHBOARD_ENV, ...PROXY_ENV } });
		const response = await fetch(new URL("/", instance.url), { headers: proxySignInHeader("alice", instance.clock.now()), redirect: "manual" });
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("/auth/login");
	});
});

describe.each(RUNTIMES)("the Instance config of proxy sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("stops boot when the proxy secret is not set", async () => {
		await expect(startOn({ config: withProxySignIn })).rejects.toThrow(
			"dashboard.proxy_secret_env: the environment variable OPEN_SHIP_PROXY_SECRET is not set",
		);
	});

	it("stops boot when the dashboard block mixes proxy sign-in and GitHub sign-in keys", async () => {
		await expect(
			startOn({
				config: (c) => {
					withProxySignIn(c);
					c.dashboard.client_id = "Iv1.x";
				},
				env: PROXY_ENV,
			}),
		).rejects.toThrow("dashboard.client_id: is not used with sign_in: proxy");
		await expect(
			startOn({
				config: (c) => {
					withDashboard(c);
					c.dashboard.proxy_secret_env = "OPEN_SHIP_PROXY_SECRET";
				},
				env: { ...DASHBOARD_ENV, ...PROXY_ENV },
			}),
		).rejects.toThrow("dashboard.proxy_secret_env: is used only with sign_in: proxy");
	});
});

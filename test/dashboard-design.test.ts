// The look of the dashboard over HTTP: the asset route, the CSP, the top bar and the status screens. The JSON answers do
// not change; test/dashboard.test.ts checks them.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Browser, DASHBOARD_ENV, PROXY_ENV, proxyBrowser, signIn, withDashboard, withProxySignIn } from "./harness/dashboard.ts";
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

/** The value of the attribute `attribute` of the first `<link rel="rel">` of a page. */
function linkHref(body: string, rel: string): string {
	const match = new RegExp(`<link rel="${rel}"[^>]*href="([^"]+)"`).exec(body);
	if (!match) throw new Error(`The page has no <link rel="${rel}">`);
	return match[1]!;
}

describe.each(RUNTIMES)("dashboard assets (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("serves the stylesheet, the font, its licence and the mark with no sign-in and a long cache time", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		const home = (await browser.page("/")).body;
		const stylesheet = linkHref(home, "stylesheet");
		const icon = linkHref(home, "icon");
		expect(stylesheet).toMatch(/^\/assets\/dashboard\.[0-9a-f]{10}\.css$/);
		expect(icon).toMatch(/^\/assets\/mark\.[0-9a-f]{10}\.svg$/);

		const anonymous = new Browser(open);
		const css = await anonymous.request(stylesheet);
		expect(css.status).toBe(200);
		expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
		expect(css.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		const text = await css.text();
		const font = /url\("?([^")]+\.woff2)"?\)/.exec(text)?.[1];
		expect(font).toMatch(/^\/assets\/geist\.[0-9a-f]{10}\.woff2$/);
		const licence = /\/assets\/geist-ofl\.[0-9a-f]{10}\.txt/.exec(text)?.[0];
		expect(licence).toBeDefined();

		const woff2 = await anonymous.request(font!);
		expect(woff2.status).toBe(200);
		expect(woff2.headers.get("content-type")).toBe("font/woff2");
		expect(woff2.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect((await anonymous.request(licence!)).status).toBe(200);
		expect(await (await anonymous.request(licence!)).text()).toContain("SIL Open Font License, Version 1.1");
		const mark = await anonymous.request(icon);
		expect(mark.status).toBe(200);
		expect(mark.headers.get("content-type")).toBe("image/svg+xml");

		for (const path of ["/assets/dashboard.css", "/assets/dashboard.0000000000.css", "/assets/other.txt", "/assets/"]) {
			expect((await anonymous.request(path)).status, path).toBe(404);
		}
	});

	it("serves the assets with no sign-in when a proxy signs people in", async () => {
		instance = await startOn({ config: withProxySignIn, env: PROXY_ENV });
		const home = (await proxyBrowser(instance, "alice").page("/")).body;
		const css = await new Browser(instance).request(linkHref(home, "stylesheet"));
		expect(css.status).toBe(200);
	});
});

/** The text of the top bar of a page as a screen reader reads it: its `<header>` with no tags and no hidden text. */
function topBar(body: string): string {
	const header = /<header[\s\S]*?<\/header>/.exec(body)?.[0];
	if (!header) throw new Error("The page has no top bar");
	return header
		.replace(/<span [^>]*aria-hidden="true"[^>]*>[^<]*<\/span>/g, "")
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

const CSP =
	"default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' https://avatars.githubusercontent.com; script-src 'self'; connect-src 'self'";

describe.each(RUNTIMES)("dashboard pages (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("keep default-src 'none' and allow only the assets, the GitHub avatars and the live view script from the asset route", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		for (const path of ["/", "/spend", "/review", "/pulls/acme/app/1", "/nowhere"]) {
			const response = await browser.request(path);
			expect(response.headers.get("content-security-policy"), path).toBe(CSP);
		}
		const signedOut = await browser.request("/auth/logout");
		expect(signedOut.headers.get("content-security-policy")).toBe(CSP);
	});

	it("send no Referer to another site, so the avatar request does not give GitHub the dashboard URL", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		for (const path of ["/", "/spend", "/review", "/pulls/acme/app/1", "/nowhere", "/auth/logout"]) {
			const response = await browser.request(path);
			expect(response.headers.get("referrer-policy"), path).toBe("same-origin");
		}
		const failed = await fetch(new URL("/auth/callback?code=x&state=forged", open.url), { redirect: "manual" });
		expect(failed.headers.get("referrer-policy")).toBe("same-origin");
	});

	it("load the live view of a Run as a script from the asset route, with the Run in a data block that does not run", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 3 });
		await open.sendComment(pr, "@open-ship review");
		await open.reviewCompleted(pr);
		const { browser } = await signIn(open, "alice");
		const name = open.reviewRunName(pr);
		const page = await browser.request(`/run?name=${encodeURIComponent(name)}`);
		expect(page.headers.get("content-security-policy")).toBe(CSP);
		const body = await page.text();
		const scripts = body.match(/<script[^>]*>/g) ?? [];
		expect(scripts).toHaveLength(2);
		const data = /<script type="application\/json" id="live-view-data">([\s\S]*?)<\/script>/.exec(body)?.[1];
		expect(JSON.parse(data!)).toMatchObject({ name });
		const src = /<script src="([^"]+)"><\/script>/.exec(body)?.[1];
		expect(src).toMatch(/^\/assets\/live-view\.[0-9a-f]{10}\.js$/);
		const script = await new Browser(open).request(src!);
		expect(script.status).toBe(200);
		expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		expect(await script.text()).toContain("/live?name=");
	});

	it("show the organization of GitHub sign-in, the nav, the avatar and Sign out in the top bar", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		const body = (await browser.page("/spend")).body;
		expect(topBar(body)).toMatch(/^Open Ship acme Pull requests AI spend Reviews alice Signed in with GitHub as alice Sign out$/);
		expect(body).toContain('href="/auth/logout"');
		expect(body).toMatch(/<a [^>]*href="\/spend" aria-current="page">AI spend<\/a>/);
		expect(body).toContain('src="https://avatars.githubusercontent.com/alice?s=64"');
	});

	it("show the one owner of the connected Repos with proxy sign-in, and no Sign out", async () => {
		instance = await startOn({ config: withProxySignIn, env: PROXY_ENV });
		const body = (await proxyBrowser(instance, "alice").page("/")).body;
		expect(topBar(body)).toBe("Open Ship acme Pull requests AI spend Reviews alice Signed in as alice");
		expect(body).not.toContain("/auth/logout");
		expect(body).not.toContain("Sign out");
	});

	it("show no organization with proxy sign-in when the connected Repos have two owners", async () => {
		instance = await startOn({
			config: (c) => {
				withProxySignIn(c);
				c.repos = ["acme/app", "globex/site"];
			},
			env: PROXY_ENV,
		});
		const bar = topBar((await proxyBrowser(instance, "alice").page("/")).body);
		expect(bar).toBe("Open Ship Pull requests AI spend Reviews alice Signed in as alice");
	});
});

describe.each(RUNTIMES)("status screens (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("say that the person is signed out, with one button to sign in again", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		const page = await browser.page("/auth/logout");
		expect(page.status).toBe(200);
		expect(page.body).toContain("<h1");
		expect(page.body).toContain("Signed out");
		expect(page.body).not.toContain("<header");
		expect(page.body.match(/<a [^>]*href="\/auth\/login"[^>]*>/g)).toHaveLength(1);
	});

	it("say that a page is not found, with one button back to Pull requests", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		const page = await browser.page("/nowhere");
		expect(page.status).toBe(404);
		expect(page.body).toContain("Not found");
		expect(page.body).toMatch(/<a [^>]*href="\/"[^>]*>.*Go to Pull requests<\/a>/);
		expect((await browser.json("/").catch(() => null))?.user).toBe("alice");
	});

	it("say that a sign-in failed, with one button to sign in again", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const response = await fetch(new URL("/auth/callback?code=x&state=forged", instance.url), { redirect: "manual" });
		const body = await response.text();
		expect(response.status).toBe(400);
		expect(body).toContain("Sign-in failed");
		expect(body).toContain("The answer from GitHub does not belong to this sign-in.");
		expect(body.match(/<a [^>]*href="\/auth\/login"[^>]*>/g)).toHaveLength(1);
	});

	it("tell a visitor with no proxy sign-in where to open the dashboard", async () => {
		instance = await startOn({ config: withProxySignIn, env: PROXY_ENV });
		const response = await fetch(new URL("/", instance.url), { headers: { accept: "text/html" } });
		expect(response.status).toBe(401);
		const body = await response.text();
		expect(body).toContain("Not signed in");
		expect(body).toContain("Open this dashboard from the page that sent you here.");
		expect(body).not.toContain("proxy");
		expect(response.headers.get("content-security-policy")).toBe(CSP);
		// The JSON answer keeps its text: a program reads it, not a person on the page.
		const json = await fetch(new URL("/", instance.url), { headers: { accept: "application/json" } });
		expect(await json.json()).toEqual({
			error: "This dashboard takes the sign-in from the proxy in front of it. Open the dashboard through that proxy.",
		});
	});

	it("tell a person who is not a member of the organization to ask an owner, with no button that signs in again", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const refused = await signIn(instance, "mallory");
		expect(refused.status).toBe(403);
		expect(refused.body).toContain("Not a member");
		expect(refused.body).toContain("Ask an owner of the acme organization on GitHub to add mallory as a member.");
		expect(refused.body).not.toContain("/auth/login");
		expect(refused.body).not.toMatch(/<a [^>]*class="[^"]*button/);
	});

	it("give a person who is not a member a Go back button to the home URL", async () => {
		instance = await startOn({
			config: (c) => {
				withDashboard(c);
				c.dashboard.home_url = "https://home.example/orgs/acme";
			},
			env: DASHBOARD_ENV,
		});
		const refused = await signIn(instance, "mallory");
		expect(refused.body).toMatch(/<a [^>]*href="https:\/\/home\.example\/orgs\/acme"[^>]*>.*Go back<\/a>/);
		expect(refused.body).not.toContain("/auth/login");
	});

	it("say in one sentence what to ask an owner when GitHub does not confirm the membership", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		instance.forge.addOrgMember("acme", "alice");
		instance.forge.refuseMembershipCheck("acme");
		const refused = await signIn(instance, "alice");
		const sentence = /<div class="status-text">[\s\S]*?<p>([\s\S]*?)<\/p>/.exec(refused.body)?.[1] ?? "";
		expect(sentence).toBe(
			"GitHub did not confirm that alice is a member of acme: ask an owner of acme to add alice, or to install the GitHub App of Open Ship on acme.",
		);
		expect(refused.body).not.toContain("Instance");
	});
});

describe.each(RUNTIMES)("the home URL of the dashboard (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	const HOME = "https://home.example/orgs/acme";

	it("links the organization in the top bar to the home URL with GitHub sign-in", async () => {
		instance = await startOn({
			config: (c) => {
				withDashboard(c);
				c.dashboard.home_url = HOME;
			},
			env: DASHBOARD_ENV,
		});
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		const body = (await browser.page("/")).body;
		expect(body).toMatch(/<a [^>]*href="https:\/\/home\.example\/orgs\/acme"[^>]*>acme<\/a>/);
		expect(topBar(body)).toMatch(/^Open Ship acme Pull requests/);
	});

	it("links the organization in the top bar to the home URL with proxy sign-in", async () => {
		instance = await startOn({
			config: (c) => {
				withProxySignIn(c);
				c.dashboard.home_url = HOME;
			},
			env: PROXY_ENV,
		});
		const body = (await proxyBrowser(instance, "alice").page("/")).body;
		expect(body).toMatch(/<a [^>]*href="https:\/\/home\.example\/orgs\/acme"[^>]*>acme<\/a>/);
	});

	it("shows the organization as plain text when no home URL is set", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		const body = (await browser.page("/")).body;
		expect(topBar(body)).toMatch(/^Open Ship acme Pull requests/);
		expect(body).not.toMatch(/<a [^>]*>acme<\/a>/);
	});

	it("gives a visitor with no proxy sign-in a Go back button to the home URL", async () => {
		instance = await startOn({
			config: (c) => {
				withProxySignIn(c);
				c.dashboard.home_url = HOME;
			},
			env: PROXY_ENV,
		});
		const response = await fetch(new URL("/", instance.url), { headers: { accept: "text/html" } });
		expect(response.status).toBe(401);
		const body = await response.text();
		expect(body).toContain("Not signed in");
		expect(body).toMatch(/<a [^>]*href="https:\/\/home\.example\/orgs\/acme"[^>]*>.*Go back<\/a>/);
		const json = await fetch(new URL("/", instance.url), { headers: { accept: "application/json" } });
		expect(json.status).toBe(401);
		expect(Object.keys((await json.json()) as object)).toEqual(["error"]);
	});

	it("gives a visitor with no proxy sign-in no button when no home URL is set", async () => {
		instance = await startOn({ config: withProxySignIn, env: PROXY_ENV });
		const response = await fetch(new URL("/", instance.url), { headers: { accept: "text/html" } });
		const body = await response.text();
		expect(body).toContain("Not signed in");
		expect(body).not.toContain("Go back");
		expect(body).not.toMatch(/<a [^>]*class="[^"]*button/);
	});
});

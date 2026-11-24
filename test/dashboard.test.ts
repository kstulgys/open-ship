import { afterEach, describe, expect, it } from "vitest";
import { DASHBOARD_ENV, signIn, withDashboard } from "./harness/dashboard.ts";
import { TestInstance } from "./harness/test-instance.ts";

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

async function startDashboard(): Promise<TestInstance> {
	instance = await TestInstance.start({ config: withDashboard, env: DASHBOARD_ENV });
	return instance;
}

describe("dashboard sign-in", () => {
	it("signs in a member of the organization and refuses anyone else", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");

		const outsider = await signIn(open, "mallory");
		expect(outsider.status).toBe(403);
		expect(outsider.body).toContain("acme");
		expect((await outsider.browser.page("/")).status).toBe(302);

		const member = await signIn(open, "alice");
		expect(member.status).toBe(302);
		const home = await member.browser.page("/");
		expect(home.status).toBe(200);
		expect(home.body).toContain("alice");
	});

	it("sends a visitor who is not signed in to GitHub sign-in", async () => {
		const open = await startDashboard();
		const response = await fetch(new URL("/", open.url), { redirect: "manual" });
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("/auth/login");
		const login = await fetch(new URL("/auth/login", open.url), { redirect: "manual" });
		const github = new URL(login.headers.get("location") ?? "");
		expect(github.origin + github.pathname).toBe("https://github.com/login/oauth/authorize");
		expect(github.searchParams.get("client_id")).toBe("Iv1.dashboard");
		expect(github.searchParams.get("redirect_uri")).toBe(new URL("/auth/callback", open.url).href);
	});

	it("refuses a callback whose state does not match the sign-in that started it", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const code = open.forge.signInCode("alice");
		const response = await fetch(new URL(`/auth/callback?code=${code}&state=forged`, open.url), { redirect: "manual" });
		expect(response.status).toBe(400);
		expect(response.headers.getSetCookie().join()).not.toContain("open_ship_session=");
	});
});

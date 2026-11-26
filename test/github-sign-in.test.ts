import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createGitHubSignIn } from "../src/forge/github-sign-in.ts";

// A GitHub Enterprise-shaped server: OAuth at the root, the API under /api/v3. The membership answer is what each test sets.
let server: Server | undefined;

afterEach(async () => {
	await new Promise((resolve) => server?.close(resolve));
	server = undefined;
});

async function startGitHub(membership: { status: number; body?: unknown }): Promise<string> {
	server = createServer((req, res) => {
		const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (req.url === "/login/oauth/access_token") return json(200, { access_token: "user-token" });
		if (req.url === "/api/v3/user") return json(200, { login: "alice" });
		if (req.url === "/api/v3/user/memberships/orgs/acme") return json(membership.status, membership.body ?? { message: "refused" });
		json(404, { message: "Not Found" });
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v3`;
}

async function signInAlice(membership: { status: number; body?: unknown }) {
	const signIn = createGitHubSignIn({ baseUrl: await startGitHub(membership) });
	return signIn.signIn({ clientId: "Iv1.x", clientSecret: "secret", code: "code", redirectUri: "http://localhost/auth/callback", organization: "acme" });
}

describe("GitHub dashboard sign-in", () => {
	it("takes an active membership as a member", async () => {
		expect(await signInAlice({ status: 200, body: { state: "active" } })).toEqual({ login: "alice", membership: "member" });
	});

	it("takes a pending invitation as not a member", async () => {
		expect(await signInAlice({ status: 200, body: { state: "pending" } })).toEqual({ login: "alice", membership: "not-member" });
	});

	it.each([403, 404])("takes a refused membership check (%i) as unconfirmed", async (status) => {
		expect(await signInAlice({ status })).toEqual({ login: "alice", membership: "unconfirmed" });
	});
});

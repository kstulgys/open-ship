import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Forge } from "../src/forge/forge.ts";
import { createGitHubForge } from "../src/forge/github.ts";

const REPO = { owner: "acme", name: "app" };
const { privateKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	publicKeyEncoding: { type: "spki", format: "pem" },
	privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

/** The part of the GitHub REST API that a file read calls: the installation, its token and the contents API. */
async function startApi(contents: (path: string) => number): Promise<{ server: Server; url: string }> {
	const server = createServer((req, res) => {
		const send = (status: number, body: unknown) =>
			res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method === "GET" && url.pathname === "/repos/acme/app/installation") return send(200, { id: 7 });
		if (req.method === "POST" && url.pathname === "/app/installations/7/access_tokens") {
			return send(201, { token: "installation-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		const file = /^\/repos\/acme\/app\/contents\/(.+)$/.exec(url.pathname);
		if (req.method === "GET" && file) {
			const status = contents(decodeURIComponent(file[1]!));
			if (status === 200) return send(200, { type: "file", encoding: "base64", content: Buffer.from("text").toString("base64") });
			return send(status, { message: status === 404 ? "Not Found" : "Server Error" });
		}
		send(404, { message: "Not Found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe("the GitHub Forge log", () => {
	let api: { server: Server; url: string };
	let forge: Forge;
	let errors: string[];
	beforeEach(async () => {
		api = await startApi((path) => (path === "broken.md" ? 500 : path === "AGENTS.md" ? 200 : 404));
		errors = [];
		forge = createGitHubForge(
			{ appId: "1", privateKey, webhookSecret: "unused", baseUrl: api.url },
			{ log: (message) => errors.push(message) },
		);
	});
	afterEach(async () => {
		await new Promise<void>((resolve) => api.server.close(() => resolve()));
	});

	it("writes no line for a missing Review instruction file", async () => {
		expect(await forge.readFile(REPO, "REVIEW.md", "main")).toBeUndefined();
		expect(await forge.readFile(REPO, "src/CLAUDE.md", "main")).toBeUndefined();
		expect(await forge.readFile(REPO, "AGENTS.md", "main")).toBe("text");
		expect(errors).toEqual([]);
	});

	it("still writes a line for an error that is not an expected 404", async () => {
		await expect(forge.readFile(REPO, "broken.md", "main")).rejects.toMatchObject({ status: 500 });
		expect(errors).toEqual([expect.stringMatching(/GET \/repos\/acme\/app\/contents\/broken\.md.* - 500 /)]);
	});

	it("still writes a line for a 404 that the Forge does not expect", async () => {
		await expect(forge.getBranchSha(REPO, "gone")).rejects.toMatchObject({ status: 404 });
		expect(errors).toEqual([expect.stringMatching(/ - 404 /)]);
	});
});

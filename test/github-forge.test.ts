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
		// A comparison of base...head: "behind" when the head does not hold the base, as GitHub answers.
		const compare = /^\/repos\/acme\/app\/compare\/(\w+)\.\.\.(\w+)$/.exec(url.pathname);
		if (req.method === "GET" && compare) {
			const [, base, head] = compare as unknown as [string, string, string];
			// A commit that GitHub does not know, as after a force push and a garbage collection.
			if (base === "gone") return send(404, { message: "Not Found" });
			if (req.headers.accept?.includes("diff")) {
				return res.writeHead(200, { "content-type": "text/plain" }).end(`diff --git a/${base} b/${head}\n`);
			}
			const status = base === head ? "identical" : base === "old" ? "ahead" : head === "old" ? "behind" : "diverged";
			// "merged": one merge commit. "long": 150 commits, and the last one is a merge commit.
			const all = Array.from({ length: head === "long" ? 150 : base === head ? 0 : 1 }, (_, i) => ({
				sha: `c${i}`,
				parents: head === "merged" || (head === "long" && i === 149) ? [{ sha: "p1" }, { sha: "p2" }] : [{ sha: "p1" }],
			}));
			const perPage = Number(url.searchParams.get("per_page") ?? 250);
			const page = Number(url.searchParams.get("page") ?? 1);
			const commits = all.slice((page - 1) * perPage, page * perPage);
			return send(200, { status, ahead_by: all.length, behind_by: 0, total_commits: all.length, commits, files: [] });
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

/** The checks API of a head commit with two failed checks, and the GitHub Actions job API. Records each job re-run. */
async function startChecksApi(reruns: string[]): Promise<{ server: Server; url: string }> {
	const server = createServer((req, res) => {
		const send = (status: number, body: unknown) =>
			res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method === "GET" && url.pathname === "/repos/acme/app/installation") return send(200, { id: 7 });
		if (req.method === "POST" && url.pathname === "/app/installations/7/access_tokens") {
			return send(201, { token: "installation-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		if (req.method === "GET" && url.pathname === "/repos/acme/app/commits/abc123/check-runs") {
			const run = (id: number, name: string, slug: string) => ({
				id,
				name,
				status: "completed",
				conclusion: "failure",
				app: { slug },
				output: { title: `${name} failed`, summary: null, text: "check output" },
			});
			return send(200, { total_count: 2, check_runs: [run(901, "test", "github-actions"), run(902, "deploy", "other-ci")] });
		}
		if (req.method === "GET" && url.pathname === "/repos/acme/app/check-suites/55/check-runs") {
			const run = (id: number, externalId: string, status: string) => ({
				id,
				name: "Open Ship Review",
				head_sha: "abc123",
				external_id: externalId,
				status,
				conclusion: status === "completed" ? "neutral" : null,
				output: { title: null, summary: null, text: null },
			});
			// A Check that moved from completed back to in_progress is a new run with the same external ID.
			const runs = [run(301, "acme/app#1/review/abc123", "completed"), run(305, "acme/app#1/review/abc123", "in_progress"), run(302, "acme/app#2/review/abc123", "completed")];
			return send(200, { total_count: runs.length, check_runs: runs });
		}
		if (req.method === "GET" && url.pathname === "/repos/acme/app/actions/jobs/901/logs") {
			return res.writeHead(200, { "content-type": "text/plain" }).end("connect ETIMEDOUT");
		}
		const rerun = /^\/repos\/acme\/app\/actions\/jobs\/(\d+)\/rerun$/.exec(url.pathname);
		if (req.method === "POST" && rerun) {
			reruns.push(rerun[1]!);
			return send(201, {});
		}
		send(404, { message: "Not Found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe("the GitHub Forge and GitHub Actions jobs", () => {
	let api: { server: Server; url: string };
	let forge: Forge;
	const reruns: string[] = [];
	beforeEach(async () => {
		reruns.length = 0;
		api = await startChecksApi(reruns);
		forge = createGitHubForge({ appId: "1", privateKey, webhookSecret: "unused", baseUrl: api.url }, { log: () => {} });
	});
	afterEach(async () => {
		await new Promise<void>((resolve) => api.server.close(() => resolve()));
	});

	it("gives the job of a failed GitHub Actions check, and no job for a check from another app", async () => {
		expect(await forge.listCheckFailures(REPO, "abc123")).toEqual([
			{ name: "test", summary: "test failed", log: "connect ETIMEDOUT", jobId: 901 },
			{ name: "deploy", summary: "deploy failed", log: "check output" },
		]);
	});

	it("lists the newest run of each external ID in a check suite", async () => {
		const checks = await forge.listSuiteChecks(REPO, 55);
		expect(checks.map((c) => [c.id, c.externalId, c.status])).toEqual([
			[305, "acme/app#1/review/abc123", "in_progress"],
			[302, "acme/app#2/review/abc123", "completed"],
		]);
	});

	it("re-runs a failed job through the GitHub Actions job API", async () => {
		await forge.rerunJob(REPO, 901);
		expect(reruns).toEqual(["901"]);
	});
});

/** The git trees API: a full tree for the commit `full`, and a truncated one for `large`, as GitHub gives a very large tree. */
async function startTreeApi(): Promise<{ server: Server; url: string }> {
	const server = createServer((req, res) => {
		const send = (status: number, body: unknown) =>
			res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method === "GET" && url.pathname === "/repos/acme/app/installation") return send(200, { id: 7 });
		if (req.method === "POST" && url.pathname === "/app/installations/7/access_tokens") {
			return send(201, { token: "installation-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		const tree = /^\/repos\/acme\/app\/git\/trees\/(\w+)$/.exec(url.pathname);
		if (req.method === "GET" && tree && url.searchParams.get("recursive") !== null) {
			const entries = [
				{ path: ".open-ship", type: "tree" },
				{ path: ".open-ship/approvals.yml", type: "blob" },
				{ path: "services/billing/.open-ship/approvals.yml", type: "blob" },
				{ path: "vendor/lib", type: "commit" },
			];
			return send(200, { sha: tree[1], tree: entries, truncated: tree[1] === "large" });
		}
		send(404, { message: "Not Found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe("the GitHub Forge file listing", () => {
	let api: { server: Server; url: string };
	let forge: Forge;
	beforeEach(async () => {
		api = await startTreeApi();
		forge = createGitHubForge({ appId: "1", privateKey, webhookSecret: "unused", baseUrl: api.url }, { log: () => {} });
	});
	afterEach(async () => {
		await new Promise<void>((resolve) => api.server.close(() => resolve()));
	});

	it("lists the files of a commit from the recursive git tree, without folders and submodules", async () => {
		expect(await forge.listFiles(REPO, "full")).toEqual([".open-ship/approvals.yml", "services/billing/.open-ship/approvals.yml"]);
	});

	it("gives no listing when GitHub truncates the tree", async () => {
		expect(await forge.listFiles(REPO, "large")).toBeUndefined();
	});
});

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

	it("reads from a comparison whether a commit holds another commit", async () => {
		expect(await forge.containsCommit(REPO, "new", "old")).toBe(true);
		expect(await forge.containsCommit(REPO, "same", "same")).toBe(true);
		expect(await forge.containsCommit(REPO, "old", "new")).toBe(false);
		expect(await forge.containsCommit(REPO, "left", "right")).toBe(false);
	});

	it("reads the diff between two commits only when the later one holds the earlier one", async () => {
		expect(await forge.getCommitDiff(REPO, "old", "new")).toEqual({ diff: "diff --git a/old b/new\n", linear: true });
		expect(await forge.getCommitDiff(REPO, "left", "right")).toBeUndefined();
		expect(await forge.getCommitDiff(REPO, "gone", "new")).toBeUndefined();
		expect(errors).toEqual([]);
	});

	it("reads from the commits of a comparison whether one of them is a merge commit, on each page", async () => {
		expect(await forge.getCommitDiff(REPO, "old", "merged")).toMatchObject({ linear: false });
		expect(await forge.getCommitDiff(REPO, "old", "long")).toMatchObject({ linear: false });
	});

	it("still writes a line for a 404 that the Forge does not expect", async () => {
		await expect(forge.getBranchSha(REPO, "gone")).rejects.toMatchObject({ status: 404 });
		expect(errors).toEqual([expect.stringMatching(/ - 404 /)]);
	});
});

/** The pulls API of three pull requests: one from a branch of the Repo, one from a fork, and one from a deleted fork. */
async function startPullsApi(): Promise<{ server: Server; url: string }> {
	const heads: Record<string, unknown> = {
		"1": { full_name: "Acme/App" },
		"2": { full_name: "outsider/app" },
		"3": null,
	};
	const server = createServer((req, res) => {
		const send = (status: number, body: unknown) =>
			res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(req.url ?? "/", "http://localhost");
		if (req.method === "GET" && url.pathname === "/repos/acme/app/installation") return send(200, { id: 7 });
		if (req.method === "POST" && url.pathname === "/app/installations/7/access_tokens") {
			return send(201, { token: "installation-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		const pull = /^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(url.pathname);
		if (req.method === "GET" && pull && pull[1]! in heads) {
			return send(200, {
				number: Number(pull[1]),
				title: "A change",
				body: null,
				draft: false,
				state: "open",
				user: { login: "octocat", type: "User" },
				head: { ref: "feature", sha: "abc123", repo: heads[pull[1]!] },
				base: { ref: "main", sha: "def456", repo: { full_name: "acme/app" } },
				mergeable: true,
				changed_files: 1,
				commits: 1,
			});
		}
		send(404, { message: "Not Found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe("the GitHub Forge pull request", () => {
	let api: { server: Server; url: string };
	let forge: Forge;
	beforeEach(async () => {
		api = await startPullsApi();
		forge = createGitHubForge({ appId: "1", privateKey, webhookSecret: "unused", baseUrl: api.url }, { log: () => {} });
	});
	afterEach(async () => {
		await new Promise<void>((resolve) => api.server.close(() => resolve()));
	});

	it("is a fork when its head repository is not the Repo or is gone, and not when its head branch is in the Repo", async () => {
		const fork = async (number: number) => (await forge.getPullRequest({ repo: REPO, number })).fork;
		expect(await fork(1)).toBe(false);
		expect(await fork(2)).toBe(true);
		expect(await fork(3)).toBe(true);
	});
});

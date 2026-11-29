// A fake of the part of the GitHub REST and GraphQL API that a Review calls, over the fake Forge. The GitHub Forge
// module talks to it over HTTP, so a test runs the real GitHub client: its authentication, its routes and its paging.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CheckRun, CommentReaction, Permission, RepoRef, SubmittedReview } from "../../src/forge/forge.ts";
import type { FakeForge } from "./fake-forge.ts";

const STATES: Readonly<Record<SubmittedReview["state"], string>> = {
	approved: "APPROVED",
	changes_requested: "CHANGES_REQUESTED",
	commented: "COMMENTED",
	dismissed: "DISMISSED",
};

/** What a route answers: JSON, or raw bytes with a content type. */
type Answer = { status: number; json?: unknown; bytes?: Buffer; type?: string };

export class FakeGitHubRestApi {
	readonly #forge: FakeForge;
	readonly #accepts: (authorization: string | undefined) => boolean;
	#server: Server | undefined;
	url = "";
	/** The number of API calls with an accepted `Authorization` header. */
	calls = 0;
	/** Each call refused for its `Authorization` header, as `METHOD path`. */
	readonly refused: string[] = [];
	/** Each call to a route that this fake does not serve, as `METHOD path`. */
	readonly unknown: string[] = [];

	/** `accepts`: whether a call with this `Authorization` header may go on; the others get 401. */
	constructor(forge: FakeForge, accepts: (authorization: string | undefined) => boolean) {
		this.#forge = forge;
		this.#accepts = accepts;
	}

	async start(): Promise<void> {
		this.#server = createServer((req, res) => {
			this.#handle(req)
				.then((answer) => write(res, answer))
				.catch((error: unknown) => {
					const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
					write(res, { status, json: { message: String((error as Error).message ?? error) } });
				});
		});
		await new Promise<void>((resolve) => this.#server!.listen(0, "127.0.0.1", resolve));
		this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
	}

	async stop(): Promise<void> {
		const server = this.#server;
		this.#server = undefined;
		if (server) {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}

	async #handle(req: IncomingMessage): Promise<Answer> {
		const url = new URL(req.url ?? "/", "http://localhost");
		const method = req.method ?? "GET";
		const route = `${method} ${url.pathname}`;
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const text = Buffer.concat(chunks).toString("utf8");
		// biome-ignore lint: request bodies are free-form JSON.
		const body: any = text === "" ? {} : JSON.parse(text);
		if (!this.#accepts(req.headers.authorization)) {
			this.refused.push(route);
			return { status: 401, json: { message: "Bad credentials" } };
		}
		this.calls++;
		const forge = this.#forge;
		if (method === "POST" && url.pathname === "/graphql") return this.#graphql(body);
		const match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
		if (!match) return this.#unknown(route);
		const repo: RepoRef = { owner: match[1]!, name: match[2]! };
		const rest = match[3] ?? "";
		const pull = /^\/pulls\/(\d+)(\/.*)?$/.exec(rest);
		if (pull) {
			const pr = { repo, number: Number(pull[1]) };
			const tail = pull[2] ?? "";
			if (method === "GET" && tail === "") {
				if (req.headers.accept?.includes("diff")) return { status: 200, bytes: Buffer.from(await forge.getPullRequestDiff(pr)), type: "text/plain" };
				const p = await forge.getPullRequest(pr);
				const full = `${repo.owner}/${repo.name}`;
				return {
					status: 200,
					json: {
						number: p.number,
						title: p.title,
						body: p.body,
						draft: p.draft,
						state: p.open ? "open" : "closed",
						user: { login: p.author, type: p.authorIsBot ? "Bot" : "User" },
						head: { ref: p.headRef, sha: p.headSha, repo: { full_name: p.headRepo } },
						base: { ref: p.baseRef, sha: p.baseSha, repo: { full_name: full } },
						mergeable: p.mergeable,
						changed_files: p.changedFiles,
						commits: p.commits,
					},
				};
			}
			if (method === "GET" && tail === "/reviews") {
				const reviews = await forge.listSubmittedReviews(pr);
				return {
					status: 200,
					json: reviews.map((r) => ({
						id: r.id,
						user: { login: r.author, type: r.authorIsBot ? "Bot" : "User" },
						state: STATES[r.state],
						commit_id: r.commitId,
						body: r.body,
						...(r.submittedAt && { submitted_at: r.submittedAt }),
					})),
				};
			}
			if (method === "POST" && tail === "/reviews") {
				if (body.event === "APPROVE") {
					const r = await forge.postApproval(pr, { commitId: body.commit_id, body: body.body });
					return { status: 200, json: { id: r.id, user: { login: r.author, type: "Bot" }, state: "APPROVED", commit_id: r.commitId, body: r.body } };
				}
				const comments = (body.comments ?? []) as { path: string; line: number; body: string }[];
				const posted = await forge.postReview(pr, {
					commitId: body.commit_id,
					body: body.body,
					comments: comments.map((c) => ({ path: c.path, line: c.line, body: c.body })),
				});
				return { status: 200, json: { id: posted.id, body: posted.body, state: "COMMENTED", commit_id: body.commit_id } };
			}
			return this.#unknown(route);
		}
		const comments = /^\/issues\/(\d+)\/comments$/.exec(rest);
		if (comments) {
			const pr = { repo, number: Number(comments[1]) };
			const toJson = (c: { id: number; body: string; author: string }) => ({ id: c.id, body: c.body, user: { login: c.author } });
			if (method === "GET") return { status: 200, json: (await forge.listComments(pr)).map(toJson) };
			if (method === "POST") return { status: 201, json: toJson(await forge.postComment(pr, body.body)) };
		}
		const comment = /^\/issues\/comments\/(\d+)(\/reactions)?$/.exec(rest);
		if (comment && method === "POST" && comment[2]) {
			await forge.addReaction(repo, Number(comment[1]), body.content as CommentReaction);
			return { status: 201, json: { content: body.content } };
		}
		if (comment && method === "PATCH" && !comment[2]) {
			const c = await forge.editComment(repo, Number(comment[1]), body.body);
			return { status: 200, json: { id: c.id, body: c.body, user: { login: c.author } } };
		}
		const checksOfRef = /^\/commits\/([^/]+)\/check-runs$/.exec(rest);
		if (checksOfRef && method === "GET") {
			const runs = forge.checks(`${repo.owner}/${repo.name}`).filter((c) => c.headSha === checksOfRef[1]);
			return { status: 200, json: { total_count: runs.length, check_runs: runs.map(checkJson) } };
		}
		if (rest === "/check-runs" && method === "POST") {
			const created = await forge.createCheck(repo, {
				name: body.name,
				headSha: body.head_sha,
				externalId: body.external_id,
				status: body.status,
				...(body.conclusion && { conclusion: body.conclusion }),
				...(body.output && { output: body.output }),
			});
			return { status: 201, json: checkJson(created) };
		}
		const check = /^\/check-runs\/(\d+)$/.exec(rest);
		if (check && method === "GET") {
			const found = forge.checks(`${repo.owner}/${repo.name}`).find((c) => c.id === Number(check[1]));
			return found ? { status: 200, json: checkJson(found) } : { status: 404, json: { message: "Not Found" } };
		}
		if (check && method === "PATCH") {
			const updated = await forge.updateCheck(repo, Number(check[1]), {
				...(body.status && { status: body.status }),
				...(body.conclusion && { conclusion: body.conclusion }),
				...(body.output && { output: body.output }),
			});
			return { status: 200, json: checkJson(updated) };
		}
		const content = /^\/contents\/(.+)$/.exec(rest);
		if (content && method === "GET") {
			const file = await forge.readFile(repo, decodeURIComponent(content[1]!), url.searchParams.get("ref") ?? "");
			if (file === undefined) return { status: 404, json: { message: "Not Found" } };
			return { status: 200, json: { type: "file", encoding: "base64", content: Buffer.from(file).toString("base64") } };
		}
		const tree = /^\/git\/trees\/(.+)$/.exec(rest);
		if (tree && method === "GET") {
			const files = await forge.listFiles(repo, decodeURIComponent(tree[1]!));
			if (files === undefined) return { status: 200, json: { truncated: true, tree: [] } };
			return { status: 200, json: { truncated: false, tree: files.map((path) => ({ path, type: "blob" })) } };
		}
		const tarball = /^\/tarball\/(.+)$/.exec(rest);
		if (tarball && method === "GET") return { status: 200, bytes: await this.#tarball(repo, tarball[1]!), type: "application/x-gzip" };
		const permission = /^\/collaborators\/([^/]+)\/permission$/.exec(rest);
		if (permission && method === "GET") {
			const level: Permission = await forge.getPermission(repo, decodeURIComponent(permission[1]!));
			return { status: 200, json: { permission: level, role_name: level } };
		}
		const pullsOfCommit = /^\/commits\/([^/]+)\/pulls$/.exec(rest);
		if (pullsOfCommit && method === "GET") {
			const sha = pullsOfCommit[1]!;
			const numbers = await forge.listOpenPullRequestsWithHead(repo, sha);
			const full = `${repo.owner}/${repo.name}`;
			return { status: 200, json: numbers.map((number) => ({ number, state: "open", head: { sha }, base: { repo: { full_name: full } } })) };
		}
		const branch = /^\/branches\/(.+)$/.exec(rest);
		if (branch && method === "GET") return { status: 200, json: { commit: { sha: await forge.getBranchSha(repo, decodeURIComponent(branch[1]!)) } } };
		if (rest === "" && method === "GET") return { status: 200, json: { default_branch: await forge.getDefaultBranch(repo) } };
		return this.#unknown(route);
	}

	/** The review threads query of a pull request. Each other query or mutation is unknown here. */
	// biome-ignore lint: request bodies are free-form JSON.
	async #graphql(body: any): Promise<Answer> {
		const query = String(body.query ?? "");
		if (!query.includes("reviewThreads")) return this.#unknown("POST /graphql");
		const { owner, name, number } = body.variables as { owner: string; name: string; number: number };
		const threads = await this.#forge.listReviewThreads({ repo: { owner, name }, number });
		// GraphQL names a GitHub App without the `[bot]` suffix that REST adds.
		const author = (c: { author: string; mine: boolean }) =>
			c.mine ? { __typename: "Bot", login: c.author.replace(/\[bot\]$/, "") } : { __typename: "User", login: c.author };
		const nodes = threads.map((t) => ({
			id: t.id,
			isResolved: t.resolved,
			path: t.path,
			line: t.line,
			originalLine: t.line,
			comments: { nodes: t.comments.map((c) => ({ body: c.body, author: author(c) })) },
		}));
		return { status: 200, json: { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } } };
	}

	/** The commit as GitHub's tarball: a gzip tar with one top folder. */
	async #tarball(repo: RepoRef, sha: string): Promise<Buffer> {
		const folder = await mkdtemp(join(tmpdir(), "open-ship-tarball-"));
		try {
			const top = `${repo.owner}-${repo.name}-${sha.slice(0, 7)}`;
			await mkdir(join(folder, top));
			await this.#forge.downloadCommit(repo, sha, join(folder, top));
			await promisify(execFile)("tar", ["-czf", join(folder, "commit.tar.gz"), "-C", folder, top]);
			return await readFile(join(folder, "commit.tar.gz"));
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	}

	#unknown(route: string): Answer {
		this.unknown.push(route);
		return { status: 501, json: { message: `The fake GitHub API does not serve ${route}` } };
	}
}

function checkJson(c: CheckRun) {
	return {
		id: c.id,
		name: c.name,
		head_sha: c.headSha,
		external_id: c.externalId ?? null,
		status: c.status,
		conclusion: c.conclusion ?? null,
		output: { title: c.output?.title ?? null, summary: c.output?.summary ?? null, text: c.output?.text ?? null },
	};
}

function write(res: ServerResponse, answer: Answer): void {
	if (answer.bytes) {
		res.writeHead(answer.status, { "content-type": answer.type ?? "application/octet-stream" }).end(answer.bytes);
		return;
	}
	res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.json ?? {}));
}

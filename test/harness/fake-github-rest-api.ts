// A fake of the part of the GitHub REST and GraphQL API that a Review calls, over the fake Forge. The GitHub Forge
// module talks to it over HTTP, so a test runs the real GitHub client: its authentication, its routes and its paging.
import { execFile } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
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

/** The GitHub App that `serveApp` creates: what the manifest conversion gives, with a private key that signs. */
export interface FakeApp {
	readonly id: number;
	readonly slug: string;
	readonly pem: string;
	readonly webhook_secret: string;
	readonly client_id: string;
	readonly client_secret: string;
	readonly html_url: string;
}

/** The installation of the app of `serveApp` on each Repo, and the token that it gives. */
const INSTALLATION_ID = 9001;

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
	/** Each accepted git call over HTTP, as `METHOD path`, such as `POST /git/acme/app.git/git-receive-pack`. */
	readonly gitCalls: string[] = [];
	/** Git calls that `holdGit` holds: each one goes on when its function is called. */
	#held: (() => void)[] | undefined;
	/** The app of `serveApp` and its installation token, when the test serves one. */
	#app: { readonly app: FakeApp; readonly token: string } | undefined;
	/** Each code that the manifest flow exchanged for the app. */
	readonly conversions: string[] = [];

	/**
	 * Serve a GitHub App, as GitHub does after the setup page creates it: the manifest conversion gives the app, and a JWT
	 * signed with its private key gives the installation of each Repo and an installation token. A call with that token
	 * passes; the other calls still go through `accepts`.
	 */
	serveApp(app: Omit<FakeApp, "pem"> = { id: 4242, slug: "open-ship-acme", webhook_secret: "whsec-from-github", client_id: "Iv1.abc123", client_secret: "client-secret-from-github", html_url: "https://github.com/apps/open-ship-acme" }): FakeApp {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
		const served = { ...app, pem };
		this.#app = { app: served, token: `ghs_fake_installation_${app.id}` };
		return served;
	}

	/** `accepts`: whether a call with this `Authorization` header may go on; the others get 401. */
	constructor(forge: FakeForge, accepts: (authorization: string | undefined) => boolean) {
		this.#forge = forge;
		this.#accepts = accepts;
	}

	/** Start the server on `host`; a container on Docker reaches it only on an address other than 127.0.0.1. */
	async start(host = "127.0.0.1"): Promise<void> {
		this.#server = createServer((req, res) => {
			if ((req.url ?? "").startsWith("/git/")) {
				this.#git(req, res).catch((error: unknown) => write(res, { status: 500, json: { message: String(error) } }));
				return;
			}
			this.#handle(req)
				.then((answer) => write(res, answer))
				.catch((error: unknown) => {
					const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
					write(res, { status, json: { message: String((error as Error).message ?? error) } });
				});
		});
		await new Promise<void>((resolve) => this.#server!.listen(0, host, resolve));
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
		const app = this.#appRoute(method, url.pathname, req.headers.authorization);
		if (app !== undefined) return app;
		const installed = this.#app !== undefined && req.headers.authorization === `token ${this.#app.token}`;
		if (!installed && !this.#accepts(req.headers.authorization)) {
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
						head: { ref: p.headRef, sha: p.headSha, repo: { full_name: p.fork ? `${p.author}/${repo.name}` : full } },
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
			if (method === "GET" && tail === "/commits") {
				const authors = await forge.listCommitAuthors(pr);
				return { status: 200, json: authors.map((login) => ({ author: { login }, committer: { login: "web-flow" } })) };
			}
			const dismissal = /^\/reviews\/(\d+)\/dismissals$/.exec(tail);
			if (method === "PUT" && dismissal) {
				await forge.dismissReview(pr, Number(dismissal[1]), body.message);
				return { status: 200, json: { id: Number(dismissal[1]), state: "DISMISSED" } };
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
			// The failed checks of other apps, such as CI, as `addCheckFailure` made them.
			const failed = (await forge.listCheckFailures(repo, checksOfRef[1]!)).map((f, i) => ({
				id: 900_000 + i,
				name: f.name,
				status: "completed",
				conclusion: "failure",
				head_sha: checksOfRef[1],
				app: { slug: "ci" },
				output: { title: f.summary, summary: f.summary, text: f.log },
			}));
			const all = [...runs.map(checkJson), ...failed];
			return { status: 200, json: { total_count: all.length, check_runs: all } };
		}
		const labels = /^\/issues\/(\d+)\/labels(?:\/(.+))?$/.exec(rest);
		if (labels && method === "POST" && labels[2] === undefined) {
			const pr = { repo, number: Number(labels[1]) };
			for (const name of body.labels as string[]) await forge.addLabel(pr, name);
			return { status: 200, json: forge.labels(`${repo.owner}/${repo.name}`, pr.number).map((name) => ({ name })) };
		}
		if (labels && method === "DELETE" && labels[2] !== undefined) {
			const pr = { repo, number: Number(labels[1]) };
			const name = decodeURIComponent(labels[2]);
			if (!forge.labels(`${repo.owner}/${repo.name}`, pr.number).includes(name)) return { status: 404, json: { message: "Label does not exist" } };
			await forge.removeLabel(pr, name);
			return { status: 200, json: forge.labels(`${repo.owner}/${repo.name}`, pr.number).map((n) => ({ name: n })) };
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
		if (rest === "" && method === "GET") {
			// On the address that the client used: a container reaches this server on another address than 127.0.0.1.
			const clone = `http://${req.headers.host ?? new URL(this.url).host}/git/${repo.owner}/${repo.name}.git`;
			return { status: 200, json: { default_branch: await forge.getDefaultBranch(repo), clone_url: clone } };
		}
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

	/**
	 * Git over HTTP (`git http-backend`) for the bare repositories of the fake Forge, at the `clone_url` of each Repo. Git
	 * sends the installation token as Basic auth with the user `x-access-token`; the token must pass `accepts`. A push
	 * that moves a branch is recorded on the fake Forge, as `pushCommits` records it.
	 */
	async #git(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		const route = `${req.method ?? "GET"} ${url.pathname}`;
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks);
		const basic = /^Basic (\S+)$/i.exec(req.headers.authorization ?? "");
		const [user, token] = basic ? Buffer.from(basic[1]!, "base64").toString("utf8").split(":") : [];
		if (user !== "x-access-token" || (token !== this.#app?.token && !this.#accepts(`token ${token}`))) {
			this.refused.push(route);
			res.writeHead(401, { "www-authenticate": 'Basic realm="fake GitHub"' }).end();
			return;
		}
		this.calls++;
		this.gitCalls.push(route);
		const held = this.#held;
		if (held) await new Promise<void>((resolve) => held.push(resolve));
		const match = /^\/git\/([^/]+)\/([^/]+)\.git(\/.*)$/.exec(url.pathname);
		if (!match) {
			write(res, this.#unknown(route));
			return;
		}
		const repo = `${match[1]}/${match[2]}`;
		const bare = await this.#forge.bareRepository(repo);
		const before = url.pathname.endsWith("/git-receive-pack") ? await branches(bare.path) : undefined;
		const env: Record<string, string> = {
			GIT_PROJECT_ROOT: bare.root,
			GIT_HTTP_EXPORT_ALL: "1",
			PATH_INFO: `/${repo}.git${match[3]}`,
			REQUEST_METHOD: req.method ?? "GET",
			QUERY_STRING: url.searchParams.toString(),
			CONTENT_TYPE: req.headers["content-type"] ?? "",
			CONTENT_LENGTH: String(body.length),
			REMOTE_USER: "x-access-token",
			REMOTE_ADDR: "127.0.0.1",
		};
		const encoding = req.headers["content-encoding"];
		if (typeof encoding === "string") env.HTTP_CONTENT_ENCODING = encoding;
		const protocol = req.headers["git-protocol"];
		if (typeof protocol === "string") env.GIT_PROTOCOL = protocol;
		const output = await cgi("git", ["http-backend"], env, body);
		if (before) {
			for (const [branch, sha] of await branches(bare.path)) {
				const old = before.get(branch);
				if (old !== undefined && old !== sha) this.#forge.notePush(repo, branch, old, sha);
			}
		}
		res.writeHead(output.status, output.headers).end(output.body);
	}

	/**
	 * Hold each accepted git call over HTTP from now on, as a slow fetch or push would. A held call is in `gitCalls`.
	 * Call the returned function to let every held call go on and to stop holding new ones.
	 */
	holdGit(): () => void {
		const held: (() => void)[] = [];
		this.#held = held;
		return () => {
			if (this.#held === held) this.#held = undefined;
			for (const go of held.splice(0)) go();
		};
	}

	/** The routes of the app of `serveApp`, or undefined for another route. */
	#appRoute(method: string, path: string, authorization: string | undefined): Answer | undefined {
		if (this.#app === undefined) return undefined;
		const conversion = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path);
		if (method === "POST" && conversion) {
			this.conversions.push(conversion[1]!);
			return { status: 201, json: this.#app.app };
		}
		const installation = method === "GET" && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(path);
		const token = method === "POST" && path === `/app/installations/${INSTALLATION_ID}/access_tokens`;
		const self = method === "GET" && path === "/app";
		if (!installation && !token && !self) return undefined;
		if (!this.#signedByApp(authorization)) {
			this.refused.push(`${method} ${path}`);
			return { status: 401, json: { message: "A JSON web token could not be decoded" } };
		}
		if (self) return { status: 200, json: { id: this.#app.app.id, slug: this.#app.app.slug, name: this.#app.app.slug, html_url: this.#app.app.html_url } };
		if (installation) return { status: 200, json: { id: INSTALLATION_ID, app_id: this.#app.app.id } };
		return { status: 201, json: { token: this.#app.token, expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
	}

	/** Whether `authorization` is `Bearer <JWT>` with an RS256 signature of the app's private key and the app ID as issuer. */
	#signedByApp(authorization: string | undefined): boolean {
		const jwt = /^bearer (.+)$/i.exec(authorization ?? "")?.[1];
		const parts = jwt?.split(".");
		if (parts?.length !== 3) return false;
		const [header, payload, signature] = parts as [string, string, string];
		const key = createPublicKey(this.#app!.app.pem);
		if (!verify("RSA-SHA256", Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url"))) return false;
		return String(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).iss) === String(this.#app!.app.id);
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

/** The branches of a bare repository and their commits. */
async function branches(bare: string): Promise<Map<string, string>> {
	const { stdout } = await promisify(execFile)("git", ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"], { cwd: bare });
	const lines = stdout.split("\n").filter((line) => line !== "");
	return new Map(lines.map((line) => line.split(" ") as [string, string]));
}

/** Run a CGI program with `body` on stdin, and split its answer into the status, the headers and the body. */
function cgi(
	file: string,
	args: readonly string[],
	env: Readonly<Record<string, string>>,
	body: Buffer,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
	return new Promise((resolve, reject) => {
		const options = { env: { ...env, PATH: process.env.PATH ?? "" }, encoding: "buffer" as const, maxBuffer: 256 * 1024 * 1024 };
		const child = execFile(file, args, options, (error, out) => {
			if (error) return reject(error);
			const crlf = out.indexOf("\r\n\r\n");
			const end = crlf >= 0 ? crlf : out.indexOf("\n\n");
			const headers: Record<string, string> = {};
			let status = 200;
			for (const line of out.subarray(0, end).toString("utf8").split(/\r?\n/)) {
				const colon = line.indexOf(":");
				if (colon < 0) continue;
				const name = line.slice(0, colon).trim();
				const value = line.slice(colon + 1).trim();
				if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
				else headers[name] = value;
			}
			resolve({ status, headers, body: out.subarray(end + (crlf >= 0 ? 4 : 2)) });
		});
		child.stdin?.end(body);
	});
}

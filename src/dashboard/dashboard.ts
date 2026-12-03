// The dashboard: an HTTP and WebSocket server in the Instance process. A person signs in with GitHub OAuth through the
// GitHub App, or through a trusted proxy in front of the Instance. The proxy names the person's GitHub login in a
// signed header. With GitHub sign-in, only members of the organization that the Instance config names can sign in.
// A Member sees the Runs of the Repos they can read, a live view of each Run, Findings, Steward pushes, Spend and
// Review numbers. No route changes Instance state (ADR 0002), with one exception (ADR 0004). With Personal sign-ins on,
// a Member connects and disconnects their own Personal sign-in on "My AI subscription". Each of those writes needs a CSRF
// token. With GitHub sign-in, the token belongs to the session cookie. With proxy sign-in, it belongs to the login and
// stops working after one hour.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { type Clock, type Json, type RunSummary, type RunView, type RunWatch, SYSTEM_CLOCK } from "../durable/durable.ts";
import type { Forge, ForgeSignIn } from "../forge/forge.ts";
import { connectsRepo, type DashboardSettings, type PersonalFallback, personalFallback } from "../instance-config/instance-config.ts";
import type { PersonalSignIns } from "../models/models.ts";
import { SEVERITIES, type Severity } from "../review/findings.ts";
import { readFindingsRecord, readReviewRunResult } from "../review/result.ts";
import { readSetupScripts } from "../steward/setup-record.ts";
import { monthOf, SPEND_AGENTS, type SpendLedger, type SpendTotal } from "../spend/spend.ts";
import { escapeHtml } from "../shared/html.ts";
import { ConnectFlows } from "./connect-flows.ts";
import { ASSET_PREFIX, serveAsset } from "./assets.ts";
import { layout, type PageContext } from "./pages/layout.ts";
import { type MySignInData, renderMySignIn } from "./pages/my-ai-subscription.ts";
import { renderPull } from "./pages/pull-request.ts";
import { renderRuns } from "./pages/pull-requests.ts";
import { type ReviewStats, renderReview } from "./pages/reviews.ts";
import { renderRun } from "./pages/run.ts";
import { renderSpend } from "./pages/spend.ts";
import {
	membershipNotConfirmedPage,
	notFoundPage,
	notMemberPage,
	notSignedInPage,
	signedOutPage,
	signInFailedPage,
} from "./pages/status.ts";
import { checkProxyCsrf, PROXY_SIGN_IN_HEADER, proxyCsrfToken, readProxySignIn } from "./proxy-sign-in.ts";
import { cookie, readCookies, SESSION_COOKIE, SESSION_SECONDS, SessionKeys, type SessionUser, STATE_COOKIE } from "./session.ts";
import { acceptWebSocket, refuseUpgrade, type WebSocketConnection } from "./websocket.ts";

/** What the dashboard reads from the Durable runtime. */
export interface DashboardRuns {
	listRuns(): Promise<RunSummary[]>;
	watchRun(name: string, listener: (view: RunView) => void): Promise<RunWatch | undefined>;
	readRecord(key: string): Promise<Json>;
}

export interface DashboardOptions {
	readonly settings: DashboardSettings;
	readonly dataDir: string;
	/** Connected Repos, `owner/name` or `owner/*` in lower case. */
	readonly repos: readonly string[];
	readonly forge: Pick<Forge, "getPermission" | "listComments">;
	readonly signIn: ForgeSignIn;
	readonly runs: DashboardRuns;
	readonly spend: Pick<SpendLedger, "run" | "total" | "month">;
	readonly log: (message: string, error?: unknown) => void;
	/** Personal sign-ins, with the fallback of the Instance config; without it, there is no "My AI subscription" page. */
	readonly personal?: { readonly signIns: PersonalSignIns } & PersonalFallback;
	/** The Instance clock: the time of connection and the time limit of a connect flow. Default: the system clock. */
	readonly clock?: Clock;
}

export interface Dashboard {
	/** Answer a dashboard request. */
	handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
	/** Answer a WebSocket upgrade for the live Run view. */
	upgrade(req: IncomingMessage, socket: Duplex): void;
	/** Close every live view. */
	close(): Promise<void>;
}

/** The only routes that change state: a Member's own connect flow and Personal sign-in (ADR 0004). */
const SIGN_IN_WRITES = new Set(["/me/sign-in/connect", "/me/sign-in/answer", "/me/sign-in/cancel", "/me/sign-in/disconnect"]);
/** The largest form body that a write route reads. */
const FORM_LIMIT = 16_384;

/** The most Runs on one page of the Runs list. */
const PAGE_SIZE = 50;

/** How long a Repo permission answer from the Forge is reused. */
const PERMISSION_TTL_MS = 60_000;
const STATE_SECONDS = 600;

/** A Steward push, as its comment on the pull request records it. */
export interface StewardPush {
	readonly run: string;
	readonly sha: string;
	readonly comment: string;
}

/** The marker names the Steward Run, or one round of it (`<run> round <n>`). */
const PUSH_MARKER = /<!-- open-ship-steward: (.+?) push ([0-9a-f]{7,64}) -->/;

export async function createDashboard(options: DashboardOptions): Promise<Dashboard> {
	const { settings, forge, runs, spend } = options;
	const keys = await SessionKeys.open(options.dataDir);
	const secure = settings.publicUrl?.startsWith("https://") ?? false;
	const permissions = new Map<string, { readable: boolean; at: number }>();
	const live = new Set<{ connection: WebSocketConnection; watch?: RunWatch }>();
	const personal = options.personal;
	const clock = options.clock ?? SYSTEM_CLOCK;
	const flows = personal && new ConnectFlows(personal.signIns, clock);
	const github = settings.signIn.kind === "github" ? settings.signIn : undefined;
	const proxy = settings.signIn.kind === "proxy" ? settings.signIn : undefined;
	const organization = github ? github.organization : soleOwner(options.repos);
	let closing = false;

	async function canRead(user: SessionUser, repo: string | undefined): Promise<boolean> {
		if (repo === undefined) return false;
		const full = repo.toLowerCase();
		if (!connectsRepo(options.repos, full)) return false;
		const key = `${user.login.toLowerCase()}:${full}`;
		const cached = permissions.get(key);
		if (cached && Date.now() - cached.at < PERMISSION_TTL_MS) return cached.readable;
		const [owner = "", name = ""] = full.split("/");
		const readable = (await forge.getPermission({ owner, name }, user.login)) !== "none";
		permissions.set(key, { readable, at: Date.now() });
		return readable;
	}

	async function readableRepos(user: SessionUser): Promise<string[]> {
		const result: string[] = [];
		for (const repo of await connectedRepos()) if (await canRead(user, repo)) result.push(repo);
		return result;
	}

	/**
	 * The connected Repos by name. An `owner/*` entry stands for each Repo of that organization that has a Run, because
	 * only those Repos have something to show.
	 */
	async function connectedRepos(): Promise<string[]> {
		const named = options.repos.filter((repo) => !repo.endsWith("/*"));
		if (named.length === options.repos.length) return named;
		const withRuns = (await runs.listRuns()).flatMap((r) => (r.repo === undefined ? [] : [r.repo.toLowerCase()]));
		const matched = withRuns.filter((repo) => connectsRepo(options.repos, repo));
		return [...new Set([...named, ...matched.sort()])];
	}

	async function visibleRuns(user: SessionUser): Promise<RunSummary[]> {
		const repos = new Set(await readableRepos(user));
		return (await runs.listRuns()).filter((r) => r.repo !== undefined && repos.has(r.repo.toLowerCase()));
	}

	/** The signed-in user: from the proxy header with proxy sign-in, else from the session cookie. */
	function userOf(req: IncomingMessage): SessionUser | undefined {
		if (proxy) return readProxySignIn(req.headers[PROXY_SIGN_IN_HEADER], proxy.secret, clock.now());
		return keys.read(sessionOf(req));
	}

	function sessionOf(req: IncomingMessage): string | undefined {
		return readCookies(req.headers.cookie).get(SESSION_COOKIE);
	}

	/**
	 * The CSRF token of a write. It is bound to the session cookie value, or with proxy sign-in (which has no session
	 * cookie) to the login and a time window. A cross-site page cannot read the token, so it cannot send a write in the
	 * person's name.
	 */
	function csrfToken(req: IncomingMessage, user: SessionUser): string {
		return proxy ? proxyCsrfToken(keys, user.login, clock.now()) : keys.csrf(sessionOf(req) ?? "");
	}

	function checkCsrf(req: IncomingMessage, user: SessionUser, token: string | null | undefined): boolean {
		return proxy ? checkProxyCsrf(keys, user.login, token, clock.now()) : keys.checkCsrf(sessionOf(req), token);
	}

	function callbackUrl(req: IncomingMessage): string {
		const base = settings.publicUrl ?? `http://${req.headers.host ?? "localhost"}`;
		return `${base}/auth/callback`;
	}

	function withSpend(run: RunSummary): RunSummary & { spend: SpendTotal } {
		return { ...run, spend: spend.run(run.name) };
	}

	async function findingsOf(run: RunSummary): Promise<Json> {
		return run.workflow === "openship.review" ? await readFindingsRecord((key) => runs.readRecord(key), run.name) : null;
	}

	/** The Review numbers of one Repo, from its Review Runs. The average cost counts only the Reviews with a cost. */
	async function reviewStats(repo: string, reviews: readonly RunSummary[]): Promise<ReviewStats> {
		const findings = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
		let resolved = 0;
		let cost = 0;
		let costed = 0;
		for (const run of reviews) {
			const result = await readReviewRunResult((key) => runs.readRecord(key), run.name);
			for (const finding of result.findings ?? []) findings[finding.severity] += 1;
			resolved += result.resolvedThreads;
			const spent = spend.run(run.name).cost;
			if (spent !== null) {
				cost += spent;
				costed += 1;
			}
		}
		return { repo, reviews: reviews.length, findings, resolved, averageCost: costed === 0 ? null : cost / costed };
	}

	async function pushesOf(repo: string, number: number): Promise<StewardPush[]> {
		const [owner = "", name = ""] = repo.split("/");
		const comments = await forge.listComments({ repo: { owner, name }, number });
		const pushes: StewardPush[] = [];
		for (const comment of comments) {
			const match = PUSH_MARKER.exec(comment.body);
			if (match) {
				const run = match[1]!.replace(/ round \d+$/, "");
				pushes.push({ run, sha: match[2]!, comment: comment.body.replace(PUSH_MARKER, "").trim() });
			}
		}
		return pushes;
	}

	async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
		const json = (req.headers.accept ?? "").includes("application/json");
		const send = (status: number, data: unknown, html: () => string) => {
			if (json) {
				res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(data));
			} else {
				res.writeHead(status, htmlHeaders()).end(html());
			}
		};
		const path = url.pathname;

		// The assets hold no data, so they need no sign-in.
		if (path.startsWith(ASSET_PREFIX)) {
			serveAsset(res, path);
			return;
		}
		if (github && path === "/auth/login") {
			const state = randomBytes(16).toString("hex");
			const location = options.signIn.authorizeUrl({ clientId: github.clientId, state, redirectUri: callbackUrl(req) });
			res.writeHead(302, { location, "set-cookie": cookie(STATE_COOKIE, state, { maxAge: STATE_SECONDS, secure }) }).end();
			return;
		}
		if (github && path === "/auth/callback") {
			const state = url.searchParams.get("state");
			const code = url.searchParams.get("code");
			const expected = readCookies(req.headers.cookie).get(STATE_COOKIE);
			if (!state || !code || !expected || state !== expected) {
				res.writeHead(400, htmlHeaders()).end(signInFailedPage("The answer from GitHub does not belong to this sign-in."));
				return;
			}
			const clearState = cookie(STATE_COOKIE, "", { maxAge: 0, secure });
			const user = await options.signIn.signIn({
				clientId: github.clientId,
				clientSecret: github.clientSecret,
				code,
				redirectUri: callbackUrl(req),
				organization: github.organization,
			});
			if (!user) {
				res.writeHead(400, { ...htmlHeaders(), "set-cookie": clearState }).end(signInFailedPage("GitHub refused the sign-in code."));
				return;
			}
			if (user.membership !== "member") {
				const page =
					user.membership === "not-member"
						? notMemberPage(user.login, github.organization, settings.homeUrl)
						: membershipNotConfirmedPage(user.login, github.organization);
				res.writeHead(403, { ...htmlHeaders(), "set-cookie": clearState }).end(page);
				return;
			}
			res
				.writeHead(302, {
					location: "/",
					"set-cookie": [clearState, cookie(SESSION_COOKIE, keys.issue(user), { maxAge: SESSION_SECONDS, secure })],
				})
				.end();
			return;
		}
		if (github && path === "/auth/logout") {
			res
				.writeHead(200, { ...htmlHeaders(), "set-cookie": cookie(SESSION_COOKIE, "", { maxAge: 0, secure }) })
				.end(signedOutPage());
			return;
		}

		const user = userOf(req);
		if (!user && proxy) {
			const message = "This dashboard takes the sign-in from the proxy in front of it. Open the dashboard through that proxy.";
			send(401, { error: message }, () => notSignedInPage(settings.homeUrl));
			return;
		}
		if (!user) {
			if (json) send(401, { error: "Sign in first: /auth/login" }, () => "");
			else res.writeHead(302, { location: "/auth/login" }).end();
			return;
		}
		const page: PageContext = {
			login: user.login,
			...(organization !== undefined && { organization }),
			...(settings.homeUrl !== undefined && { homeUrl: settings.homeUrl }),
			mySignIn: flows !== undefined,
			signOut: github !== undefined,
			now: clock.now(),
		};
		const notFound = () => send(404, { error: "not found" }, () => notFoundPage());

		if (path === "/") {
			// Paging comes after the permission filter, so a page is full while more readable Runs exist.
			const paged = pageOf(await visibleRuns(user), url.searchParams.get("before"));
			if (!paged) {
				const message = "The page cursor (before) is not valid. Open the first page of Runs and follow its links.";
				send(400, { error: message }, () =>
					layout(page, {
						title: "Bad page cursor",
						nav: "pulls",
						body: `<p>${escapeHtml(message)}</p><p class="pager"><a href="/">First page</a></p>`,
					}),
				);
				return;
			}
			const { runs: list, next } = paged;
			const rows = list.map(withSpend);
			send(200, { user: user.login, runs: rows, next }, () => renderRuns(page, rows, next));
			return;
		}
		const pull = /^\/pulls\/([\w.-]+)\/([\w.-]+)\/(\d+)$/.exec(path);
		if (pull) {
			const repo = `${pull[1]}/${pull[2]}`.toLowerCase();
			const number = Number(pull[3]);
			if (!(await canRead(user, repo))) return notFound();
			const list = (await runs.listRuns())
				.filter((r) => r.repo?.toLowerCase() === repo && r.pullRequest === number)
				.map(withSpend);
			const findings = await Promise.all(list.map(async (r) => ({ run: r.name, findings: await findingsOf(r) })));
			const pushes = await pushesOf(repo, number);
			const total = spend.total({ repo, pullRequest: number });
			const data = { repo, pullRequest: number, runs: list, findings: findings.filter((f) => f.findings !== null), pushes, spend: total };
			send(200, data, () => renderPull(page, data));
			return;
		}
		if (path === "/run") {
			const name = url.searchParams.get("name") ?? "";
			const run = (await runs.listRuns()).find((r) => r.name === name);
			if (!run || !(await canRead(user, run.repo))) return notFound();
			const findings = await findingsOf(run);
			const pushes =
				run.workflow === "openship.steward" && run.repo && run.pullRequest !== undefined
					? (await pushesOf(run.repo, run.pullRequest)).filter((p) => p.run === run.name)
					: [];
			const setupScripts = run.workflow === "openship.steward" ? await readSetupScripts((key) => runs.readRecord(key), run.name) : [];
			const data = { run: withSpend(run), findings, pushes, setupScripts };
			send(200, data, () => renderRun(page, data, personal?.signIns.providers));
			return;
		}
		if (path === "/me/sign-in" && personal && flows) {
			const signIn = await personal.signIns.read(user.login);
			const data: MySignInData = {
				csrf: csrfToken(req, user),
				...personalFallback(personal),
				providers: personal.signIns.providers,
				signIn: signIn ? { provider: signIn.provider, connectedAt: new Date(signIn.connectedAt).toISOString(), state: signIn.state } : null,
				flow: flows.view(user.login) ?? null,
			};
			send(200, data, () => renderMySignIn(page, data));
			return;
		}
		if (path === "/spend") {
			const month = monthParam(url);
			// Totals sum only the Repos this person can read, so the page tells nothing about the others.
			const readable = await readableRepos(user);
			const agents = Object.fromEntries(SPEND_AGENTS.map((agent) => [agent, spend.total({ month, repos: readable, agent })]));
			const repos = readable.map((repo) => ({
				repo,
				total: spend.total({ month, repo }),
				agents: Object.fromEntries(SPEND_AGENTS.map((agent) => [agent, spend.total({ month, repo, agent })])),
			}));
			// "Paid by your AI subscription": the tokens that the Member's own Personal sign-in paid for, in the same Repos.
			const payer = user.login;
			const mine = personal && {
				total: spend.total({ month, repos: readable, payer }),
				agents: Object.fromEntries(SPEND_AGENTS.map((agent) => [agent, spend.total({ month, repos: readable, agent, payer })])),
				repos: readable.map((repo) => ({
					repo,
					total: spend.total({ month, repo, payer }),
					agents: Object.fromEntries(SPEND_AGENTS.map((agent) => [agent, spend.total({ month, repo, agent, payer })])),
				})),
			};
			const data = { month, total: spend.total({ month, repos: readable }), agents, repos, ...(mine && { mine }) };
			send(200, data, () => renderSpend(page, data));
			return;
		}
		if (path === "/review") {
			const month = monthParam(url);
			// A Review counts in the month (UTC) when it started, and only in the Repos this person can read.
			const reviews = (await runs.listRuns()).filter(
				(r) => r.workflow === "openship.review" && r.startedAt !== undefined && monthOf(new Date(r.startedAt)) === month,
			);
			const readable = await readableRepos(user);
			const repos = await Promise.all(readable.map((repo) => reviewStats(repo, reviews.filter((r) => r.repo?.toLowerCase() === repo))));
			const data = { month, repos };
			send(200, data, () => renderReview(page, data));
			return;
		}
		notFound();
	}

	/** The month (UTC, `YYYY-MM`) that the `month` parameter names; the current month when it names none. */
	function monthParam(url: URL): string {
		const month = url.searchParams.get("month") ?? "";
		return /^\d{4}-\d{2}$/.test(month) ? month : spend.month();
	}

	/**
	 * A write of "My AI subscription": the signed-in Member starts their connect flow, answers its prompt or cancels it, or
	 * disconnects their Personal sign-in.
	 */
	async function write(req: IncomingMessage, res: ServerResponse, path: string, connectFlows: ConnectFlows): Promise<void> {
		const text = (status: number, message: string): void => {
			res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end(message);
		};
		const body = await readForm(req);
		if (body === undefined) return text(413, "The form is too large.");
		const user = userOf(req);
		if (!user || !checkCsrf(req, user, body.get("csrf"))) {
			return text(403, "The request has no valid session or CSRF token. Open My AI subscription again and send the form from there.");
		}
		if (path === "/me/sign-in/connect") {
			const provider = body.get("provider") ?? "";
			if (!personal!.signIns.providers.some((p) => p.id === provider)) return text(400, "No Model role maps a model to this provider.");
			if ((await connectFlows.start(user.login, provider)) === "busy") {
				const open = connectFlows.view(user.login)?.provider ?? provider;
				return text(409, `A sign-in to ${open} is in progress. Finish it or cancel it first.`);
			}
		} else if (path === "/me/sign-in/cancel") {
			if (!connectFlows.cancel(user.login)) return text(409, "No sign-in is in progress.");
		} else if (path === "/me/sign-in/disconnect") {
			// Disconnect also cancels the open flow, so that the flow cannot bring a sign-in back.
			const cancelled = connectFlows.cancel(user.login);
			if (!(await personal!.signIns.disconnect(user.login)) && !cancelled) return text(409, "You have no Personal sign-in.");
		} else if (!(await connectFlows.answer(user.login, body.get("code") ?? ""))) {
			return text(409, "No sign-in waits for a code.");
		}
		res.writeHead(303, { location: "/me/sign-in" }).end();
	}

	async function upgrade(req: IncomingMessage, socket: Duplex): Promise<void> {
		const url = new URL(req.url ?? "/", "http://localhost");
		if (url.pathname !== "/live") return refuseUpgrade(socket, 404, "Not Found");
		const origin = req.headers.origin;
		if (origin !== undefined && !sameOrigin(origin, req.headers.host, settings.publicUrl)) return refuseUpgrade(socket, 403, "Forbidden");
		const user = userOf(req);
		if (!user) return refuseUpgrade(socket, 401, "Unauthorized");
		const name = url.searchParams.get("name") ?? "";
		const run = (await runs.listRuns()).find((r) => r.name === name);
		if (!run || !(await canRead(user, run.repo))) return refuseUpgrade(socket, 404, "Not Found");
		if (closing) return refuseUpgrade(socket, 503, "Service Unavailable");
		const connection = acceptWebSocket(req, socket);
		if (!connection) return;
		const entry: { connection: WebSocketConnection; watch?: RunWatch } = { connection };
		live.add(entry);
		connection.closed.then(async () => {
			live.delete(entry);
			await entry.watch?.stop();
		});
		const watch = await runs.watchRun(name, (view) => connection.send(JSON.stringify({ type: "view", ...view })));
		if (!watch) {
			connection.close(1011);
			return;
		}
		entry.watch = watch;
		// The storage closed: the Instance stops. A client connects again and gets the current view.
		watch.closed.then(() => connection.close(1012));
	}

	return {
		async handle(req, res) {
			const url = new URL(req.url ?? "/", "http://localhost");
			if (req.method === "POST" && flows && SIGN_IN_WRITES.has(url.pathname)) {
				await write(req, res, url.pathname, flows);
				return;
			}
			if (req.method !== "GET" && req.method !== "HEAD") {
				res.writeHead(405, { allow: "GET, HEAD", "content-type": "text/plain" }).end("The dashboard only reads.");
				return;
			}
			await route(req, res, url);
		},
		upgrade(req, socket) {
			upgrade(req, socket).catch((error) => {
				options.log("Live view failed", error);
				if (socket.writable) refuseUpgrade(socket, 500, "Internal Server Error");
			});
		},
		async close() {
			closing = true;
			flows?.close();
			const entries = [...live];
			live.clear();
			for (const entry of entries) entry.connection.close(1001);
			await Promise.all(entries.map((e) => e.watch?.stop()));
		},
	};
}

/**
 * Runs, newest first: by start time, then by name, so that a cursor marks one place in the list even when two Runs
 * started in the same millisecond.
 */
function newestFirst(a: Pick<RunSummary, "startedAt" | "name">, b: Pick<RunSummary, "startedAt" | "name">): number {
	return (b.startedAt ?? 0) - (a.startedAt ?? 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** The cursor after `run`: its start time and its name. */
function cursorOf(run: RunSummary): string {
	return `${run.startedAt ?? 0}~${run.name}`;
}

/**
 * One page of the Runs list: the newest `PAGE_SIZE` Runs after the cursor `before` (none: from the newest Run), and the
 * path of the next page, or `null` when no Runs are left. `undefined` when `before` is not a cursor that `cursorOf` makes.
 */
function pageOf(runs: readonly RunSummary[], before: string | null): { runs: RunSummary[]; next: string | null } | undefined {
	const sorted = [...runs].sort(newestFirst);
	let after: { name: string; startedAt: number } | undefined;
	if (before !== null) {
		const cursor = /^(\d{1,16})~(.+)$/s.exec(before);
		const startedAt = Number(cursor?.[1]);
		// A start time past the safe integers would lose precision and give a wrong page.
		if (!cursor || !Number.isSafeInteger(startedAt)) return undefined;
		after = { name: cursor[2]!, startedAt };
	}
	const rest = after ? sorted.filter((r) => newestFirst(after, r) < 0) : sorted;
	const page = rest.slice(0, PAGE_SIZE);
	const next = rest.length > PAGE_SIZE ? `/?before=${encodeURIComponent(cursorOf(page[page.length - 1]!))}` : null;
	return { runs: page, next };
}

/** The fields of a form body; `undefined` when the body is larger than `FORM_LIMIT`. */
async function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > FORM_LIMIT) return undefined;
		chunks.push(chunk as Buffer);
	}
	return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/**
 * The one owner of the connected Repos, as the first Repo spells it; `undefined` when they have two owners or more. GitHub
 * owners do not depend on case, so "Acme" and "acme" are one owner.
 */
function soleOwner(repos: readonly string[]): string | undefined {
	const owners = new Set(repos.map((repo) => repo.split("/")[0]!.toLowerCase()));
	return owners.size === 1 ? repos[0]?.split("/")[0] : undefined;
}

function sameOrigin(origin: string, host: string | undefined, publicUrl: string | undefined): boolean {
	try {
		const url = new URL(origin);
		if (publicUrl !== undefined && url.origin === new URL(publicUrl).origin) return true;
		return url.host === host;
	} catch {
		return false;
	}
}

export const CONTENT_SECURITY_POLICY =
	"default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self' https://avatars.githubusercontent.com; script-src 'self'; connect-src 'self'";

function htmlHeaders(): Record<string, string> {
	return {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "no-store",
		"x-frame-options": "DENY",
		// The stylesheet, the font, the mark and the one script (the live view of a Run) come from the asset route; the
		// avatars come from GitHub. The live view connects only to this host.
		"content-security-policy": CONTENT_SECURITY_POLICY,
		// A request to another site, such as the avatar from GitHub, carries no Referer, so it does not give out the
		// dashboard URL.
		"referrer-policy": "same-origin",
	};
}

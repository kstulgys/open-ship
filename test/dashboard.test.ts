import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Browser, DASHBOARD_ENV, frameText, signIn, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

/** A dollar amount as the dashboard writes it: two decimals, or four under one cent. */
function dollarText(cost: number): string {
	return cost > 0 && cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

/** The name of a month (`YYYY-MM`, UTC): "November 2026". */
function monthName(month: string): string {
	return new Date(`${month}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** The link of the month picker to `href`: its accessible name and its visible text (no hidden text, no tags). */
function monthStep(body: string, href: string): { name: string; visible: string } {
	const link = new RegExp(`<a ([^>]*href="${href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*)>((?:(?!</a>).)*)</a>`).exec(body);
	if (!link) throw new Error(`No link to ${href}`);
	const visible = link[2]!.replace(/<span class="sr-only">[^<]*<\/span>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
	return { name: /aria-label="([^"]*)"/.exec(link[1]!)?.[1] ?? "", visible };
}

async function startDashboard(): Promise<TestInstance> {
	instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
	return instance;
}

describe.each(RUNTIMES)("dashboard sign-in (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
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

	it("says that the app may not be installed on the organization when GitHub refuses the membership check", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		open.forge.refuseMembershipCheck("acme");

		const refused = await signIn(open, "alice");
		expect(refused.status).toBe(403);
		expect(refused.body).toContain("GitHub did not confirm");
		expect(refused.body).toContain("install the GitHub App of Open Ship on acme");
		expect(refused.body).not.toContain("Not a member");
		expect((await refused.browser.page("/")).status).toBe(302);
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

/** The text of an HTML page, with each tag as a space. */
function textOf(html: string): string {
	return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

/** The Review Run of the head commit of `pr`, by the name its Check on the Forge carries. */
function runOf(pr: FakePullRequest): string {
	return instance!.reviewRunName(pr);
}

async function review(open: TestInstance, pr: FakePullRequest): Promise<void> {
	await open.sendComment(pr, "@open-ship review");
	await open.reviewCompleted(pr);
}

describe.each(RUNTIMES)("Repos a user cannot read (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("hides their Runs from the pages and refuses their live view", async () => {
		instance = await startOn({
			config: (c) => {
				withDashboard(c);
				c.repos = ["acme/app", "acme/secret"];
			},
			env: DASHBOARD_ENV,
		});
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.addOrgMember("acme", "bob");
		open.forge.setPermission("acme/secret", "alice", "none");
		const visible = open.forge.addPullRequest({ repo: "acme/app", number: 1 });
		const hidden = open.forge.addPullRequest({ repo: "acme/secret", number: 2 });
		await review(open, visible);
		await review(open, hidden);

		const { browser: alice } = await signIn(open, "alice");
		const runs = (await alice.json("/")).runs as { name: string; repo: string }[];
		expect(runs.map((r) => r.name)).toEqual([runOf(visible)]);
		const home = await alice.page("/");
		expect(home.body).toContain('href="/pulls/acme/app/1"');
		expect(home.body).not.toContain("acme/secret");
		expect((await alice.page("/pulls/acme/secret/2")).status).toBe(404);
		expect((await alice.page(`/run?name=${encodeURIComponent(runOf(hidden))}`)).status).toBe(404);
		expect((await alice.json("/spend")).repos.map((r: { repo: string }) => r.repo)).toEqual(["acme/app"]);
		await expect(alice.live(runOf(hidden))).rejects.toThrow();

		const ownLive = await alice.live(runOf(visible));
		expect((await ownLive.waitFor(() => true)).run.name).toBe(runOf(visible));
		ownLive.close();

		const { browser: bob } = await signIn(open, "bob");
		const all = (await bob.json("/")).runs as { name: string }[];
		expect(all.map((r) => r.name).sort()).toEqual([runOf(visible), runOf(hidden)].sort());
	});

	it("refuses the live view to a visitor who is not signed in", async () => {
		const open = await startDashboard();
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 3 });
		await review(open, pr);
		await expect(new Browser(open).live(runOf(pr))).rejects.toThrow();
	});
});

describe.each(RUNTIMES)("Runs list paging (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("refuses a page cursor that is not a start time and a Run name", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");

		for (const before of ["99999999999999999999~run", "1e3~run", "abc", "12~"]) {
			const page = await browser.page(`/?before=${encodeURIComponent(before)}`);
			expect(page.status, before).toBe(400);
			expect(page.body).toContain("cursor");
		}
		expect((await browser.page("/")).status).toBe(200);
	});

	it("shows the newest 50 readable Runs on each page, with a link to the next page", async () => {
		instance = await startOn({
			config: (c) => {
				withDashboard(c);
				c.repos = ["acme/app", "acme/secret"];
			},
			env: DASHBOARD_ENV,
		});
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.setPermission("acme/secret", "alice", "none");
		// 120 Runs that alice can read, and 30 that she cannot read between them.
		const prs = Array.from({ length: 150 }, (_, i) =>
			open.forge.addPullRequest({ repo: i % 5 === 4 ? "acme/secret" : "acme/app", number: i + 1 }),
		);
		for (let i = 0; i < prs.length; i += 15) await Promise.all(prs.slice(i, i + 15).map((pr) => review(open, pr)));
		const readable = prs.filter((pr) => pr.repo === "acme/app").map(runOf);

		const { browser } = await signIn(open, "alice");
		type Page = { runs: { name: string; repo: string; startedAt: number }[]; next: string | null };
		const first = await browser.json<Page>("/");
		const second = await browser.json<Page>(first.next!);
		const third = await browser.json<Page>(second.next!);

		expect([first.runs.length, second.runs.length, third.runs.length]).toEqual([50, 50, 20]);
		expect(third.next).toBeNull();
		const all = [...first.runs, ...second.runs, ...third.runs];
		expect(all.every((r) => r.repo === "acme/app")).toBe(true);
		expect(all.map((r) => r.name).sort()).toEqual([...readable].sort());
		const started = all.map((r) => r.startedAt);
		expect(started).toEqual([...started].sort((a, b) => b - a));

		expect((await browser.page("/")).body).toContain(`<a href="${first.next}">Older</a>`);
		expect((await browser.page(second.next!)).body).not.toContain(">Older<");
	}, 60_000);
});

const STREAMED =
	"Reading the diff of src/sum.ts first. The loop now starts the total at 1, so the sum of no values is 1 and not 0. " +
	"Every caller that sums an empty list gets the wrong answer.";

describe.each(RUNTIMES)("live Run view (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("sends the current view first, then live updates as the model streams", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 4 });
		const hold = open.lens.holdStream(STREAMED, [{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await open.sendComment(pr, "@open-ship review");
		await hold.reached;
		// pi-durable hands streamed text to watchers every 100 ms.
		await new Promise((resolve) => setTimeout(resolve, 300));

		const live = await browser.live(runOf(pr));
		const first = await live.waitFor(() => true);
		expect(first.type).toBe("view");
		expect(first.run).toMatchObject({ name: runOf(pr), status: "running", repo: "acme/app", pullRequest: 4 });
		if (currentRuntime === "old") {
			const partial = first.agents.map((a: { streaming?: string }) => a.streaming ?? "").find((s: string) => s !== "");
			expect(partial).toBeTruthy();
			expect(STREAMED.startsWith(partial)).toBe(true);
		} else {
			// The Instance program shows what a session stored, and not the text that the model streams now: the live
			// events of a session stay in the object that hosts it.
			expect(first.agents.some((a: { busy: boolean }) => a.busy)).toBe(true);
		}
		expect(frameText(first)).not.toContain(STREAMED);

		hold.release();
		const done = await live.waitFor((f) => f.run.status === "completed");
		expect(frameText(done)).toContain(STREAMED);
		expect(frameText(done)).toContain("submit_findings");
		live.close();
	});

	it("starts again from the current state after an Instance restart", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 5 });
		const hold = open.lens.holdStream(STREAMED);
		await open.sendComment(pr, "@open-ship review");
		await hold.reached;

		const before = await browser.live(runOf(pr));
		// The old runtime shows the streamed text; the Instance program shows that the agent works.
		await before.waitFor((f) => f.agents.some((a: { streaming?: string; busy: boolean }) => (currentRuntime === "old" ? a.streaming : a.busy)));
		await open.restart();
		await before.waitClosed();

		// The session cookie outlives the restart.
		const after = await browser.live(runOf(pr));
		const first = await after.waitFor(() => true);
		expect(first.run.name).toBe(runOf(pr));
		expect(first.agents.length).toBeGreaterThan(0);
		const done = await after.waitFor((f) => f.run.status === "completed");
		expect(done.agents.every((a: { busy: boolean }) => !a.busy)).toBe(true);
		after.close();

		const reconnected = await browser.live(runOf(pr));
		expect((await reconnected.waitFor(() => true)).run.status).toBe("completed");
		reconnected.close();
	});
});

const PRICES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

describe.each(RUNTIMES)("Spend page (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("totals Spend per Agent and Repo for a month as the Spend ledger records it", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		open.now = new Date("2026-11-20T10:00:00Z");
		open.lens.prices = PRICES;
		open.verifier.prices = PRICES;
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 6 });
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await review(open, pr);

		const usages = [...open.lens.usages, ...open.verifier.usages];
		const cost = usages.reduce((sum, u) => sum + u.cost.total, 0);
		const tokens = usages.reduce((sum, u) => sum + u.totalTokens, 0);
		expect(cost).toBeGreaterThan(0);

		const { browser } = await signIn(open, "alice");
		const november = await browser.json("/spend?month=2026-11");
		expect(november.month).toBe("2026-11");
		expect(november.total.cost).toBeCloseTo(cost, 10);
		expect(november.total.totalTokens).toBe(tokens);
		expect(november.agents.review.cost).toBeCloseTo(cost, 10);
		expect(november.agents.steward.totalTokens).toBe(0);
		expect(november.repos).toEqual([
			{ repo: "acme/app", total: november.total, agents: november.agents },
		]);
		const page = await browser.page("/spend?month=2026-11");
		expect(page.body).toContain("November 2026");
		expect(page.body).toContain(`id="total">${dollarText(cost)}<`);
		// The calls have a cost, so the page shows dollars and no tokens.
		expect(page.body).not.toContain(`${tokens.toLocaleString("en-US")} tokens`);

		const october = await browser.json("/spend?month=2026-10");
		expect(october.total.totalTokens).toBe(0);

		const runs = (await browser.json("/")).runs as { spend: { cost: number } }[];
		expect(runs[0]!.spend.cost).toBeCloseTo(cost, 10);
	});
});

describe.each(RUNTIMES)("Spend page and Repos a user cannot read (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("shows and totals only the Repos the signed-in person can read", async () => {
		instance = await startOn({
			config: (c) => {
				withDashboard(c);
				c.repos = ["acme/app", "acme/secret"];
			},
			env: DASHBOARD_ENV,
		});
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.addOrgMember("acme", "bob");
		open.forge.setPermission("acme/secret", "alice", "none");
		open.now = new Date("2026-11-20T10:00:00Z");
		open.lens.prices = PRICES;
		open.verifier.prices = PRICES;
		await review(open, open.forge.addPullRequest({ repo: "acme/app", number: 1 }));
		const readable = [...open.lens.usages, ...open.verifier.usages];
		const readableCost = readable.reduce((sum, u) => sum + u.cost.total, 0);
		const readableTokens = readable.reduce((sum, u) => sum + u.totalTokens, 0);
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await review(open, open.forge.addPullRequest({ repo: "acme/secret", number: 2 }));
		const all = [...open.lens.usages, ...open.verifier.usages];
		const allCost = all.reduce((sum, u) => sum + u.cost.total, 0);
		const allTokens = all.reduce((sum, u) => sum + u.totalTokens, 0);
		expect(allTokens).toBeGreaterThan(readableTokens);

		const { browser: alice } = await signIn(open, "alice");
		const spend = await alice.json("/spend?month=2026-11");
		expect(spend.repos.map((r: { repo: string }) => r.repo)).toEqual(["acme/app"]);
		expect(spend.total.cost).toBeCloseTo(readableCost, 10);
		expect(spend.total.totalTokens).toBe(readableTokens);
		expect(spend.agents.review.totalTokens).toBe(readableTokens);
		const page = await alice.page("/spend?month=2026-11");
		expect(page.body).toContain(`id="total">${dollarText(readableCost)}<`);
		expect(page.body).not.toContain(dollarText(allCost));
		expect(page.body).not.toContain("acme/secret");

		const { browser: bob } = await signIn(open, "bob");
		const everything = await bob.json("/spend?month=2026-11");
		expect(everything.total.cost).toBeCloseTo(allCost, 10);
		expect(everything.total.totalTokens).toBe(allTokens);
	});
});

describe.each(RUNTIMES)("pull request page (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("lists the Runs of a pull request with the Findings each Review posted", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 7 });
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so <b>sum([])</b> is 1." }]);
		await review(open, pr);

		const { browser } = await signIn(open, "alice");
		const data = await browser.json("/pulls/acme/app/7");
		expect(data.runs.map((r: { name: string }) => r.name)).toEqual([runOf(pr)]);
		expect(data.findings).toEqual([
			{ run: runOf(pr), findings: [expect.objectContaining({ path: "src/sum.ts", line: 2, severity: "important" })] },
		]);
		const page = await browser.page("/pulls/acme/app/7");
		expect(page.body).toContain("so &lt;b&gt;sum([])&lt;/b&gt; is 1.");
		expect(page.body).not.toContain("<b>sum([])</b>");
		const run = await browser.page(`/run?name=${encodeURIComponent(runOf(pr))}`);
		expect(run.status).toBe(200);
		expect(run.body).toContain("src/sum.ts:2");
	});

	it("gives the Findings of each Review Run as the Review recorded them", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 9 });
		open.lens.replyWithFindings([
			{ path: "src/sum.ts", line: 2, body: "The total starts at 1." },
			{ path: "src/sum.ts", line: 40, body: "The file has no test.", severity: "nit" },
		]);
		await review(open, pr);

		const { browser } = await signIn(open, "alice");
		const id = expect.stringMatching(/^f-[0-9a-f]{8}$/);
		const recorded = [
			{ id, severity: "important", path: "src/sum.ts", line: 2, body: "The total starts at 1.", inline: true },
			{ id, severity: "nit", path: "src/sum.ts", line: 40, body: "The file has no test.", inline: false },
		];
		expect((await browser.json("/pulls/acme/app/9")).findings).toEqual([{ run: runOf(pr), findings: recorded }]);
		expect((await browser.json(`/run?name=${encodeURIComponent(runOf(pr))}`)).findings).toEqual(recorded);
	});

	it("lists each Steward push with the commit it pushed", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const pr = await open.forge.addGitPullRequest(
			{ repo: "acme/app", number: 8 },
			{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
		);
		open.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		open.steward.replyWithToolCall("edit", {
			path: "src/sum.ts",
			edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
		});
		open.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		open.steward.replyWithToolCall("finish_steward", { summary: "Fixed the start value." });
		await open.sendComment(pr, "@open-ship steward");
		await open.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && open.steward.pending === 0);
		const [commit] = await open.forge.commitsSince("acme/app", pr.headRef, pr.headSha);

		const { browser } = await signIn(open, "alice");
		const data = await browser.json("/pulls/acme/app/8");
		expect(data.pushes).toEqual([expect.objectContaining({ sha: commit!.sha })]);
		expect(data.pushes[0].comment).toContain(`git revert ${commit!.sha}`);
		const steward = data.runs.find((r: { workflow: string }) => r.workflow === "openship.steward");
		const runPage = await browser.json(`/run?name=${encodeURIComponent(steward.name)}`);
		expect(runPage.pushes.map((p: { sha: string }) => p.sha)).toEqual([commit!.sha]);
		expect(data.runs.some((r: { workflow: string }) => r.workflow === "openship.steward")).toBe(true);
		expect((await browser.page("/pulls/acme/app/8")).body).toContain(commit!.sha.slice(0, 12));
	});
	it("shows the problems that the Review found by Severity, each with its file and line", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 10 });
		open.lens.replyWithFindings([
			{ path: "src/sum.ts", line: 40, body: "The file has no test.", severity: "nit" },
			{ path: "src/sum.ts", line: 2, body: "The total starts at 1.", severity: "important" },
		]);
		await review(open, pr);

		const { browser } = await signIn(open, "alice");
		const text = textOf((await browser.page("/pulls/acme/app/10")).body);
		const order = ["Important", "src/sum.ts:2", "The total starts at 1.", "Nit", "src/sum.ts:40", "The file has no test."].map((s) =>
			text.indexOf(s),
		);
		expect(order.every((at) => at >= 0)).toBe(true);
		expect(order).toEqual([...order].sort((a, b) => a - b));
	});

	it("puts the AI spend and a link to GitHub at the top, and links each Run to its Run page", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		// Prices high enough that the Review costs more than one cent, so the page shows two decimals.
		const prices = { input: 30, output: 150, cacheRead: 3, cacheWrite: 37.5 };
		open.lens.prices = prices;
		open.verifier.prices = prices;
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 11 });
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await review(open, pr);
		const cost = [...open.lens.usages, ...open.verifier.usages].reduce((sum, u) => sum + u.cost.total, 0);
		expect(cost).toBeGreaterThan(0.01);

		const { browser } = await signIn(open, "alice");
		const body = (await browser.page("/pulls/acme/app/11")).body;
		const github = body.indexOf('href="https://github.com/acme/app/pull/11"');
		expect(github).toBeGreaterThan(0);
		expect(textOf(body)).toContain("Open on GitHub");
		const spent = body.indexOf(`$${cost.toFixed(2)}`);
		expect(spent).toBeGreaterThan(0);
		expect(spent).toBeLessThan(body.indexOf("src/sum.ts:2"));
		expect(body).toContain(`href="/run?name=${encodeURIComponent(runOf(pr))}"`);
	});

	it("says in plain words that a pull request has no Review, no fixes and no Runs yet", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const { browser } = await signIn(open, "alice");
		const page = await browser.page("/pulls/acme/app/12");
		expect(page.status).toBe(200);
		const text = textOf(page.body);
		expect(text).toContain("No Review yet");
		expect(text).toContain("No fixes yet");
		expect(text).toContain("No Runs yet");
		expect((await browser.json("/pulls/acme/app/12")).runs).toEqual([]);
	});
});

describe.each(RUNTIMES)("read-only server (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("has no route that changes Instance state", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 9 });
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await review(open, pr);
		const { browser } = await signIn(open, "alice");
		const { browser: observer } = await signIn(open, "alice");
		const paths = [
			"/",
			"/pulls/acme/app/9",
			`/run?name=${encodeURIComponent(runOf(pr))}`,
			"/spend",
			"/live",
			"/auth/login",
			"/auth/callback",
			"/auth/logout",
			"/anything-else",
		];
		const state = async () => ({
			checks: open.forge.checks("acme/app"),
			comments: open.forge.comments("acme/app", 9),
			reviews: open.forge.reviews("acme/app", 9),
			spend: (await observer.json("/spend")).total,
			runs: (await observer.json("/")).runs,
		});
		const before = await state();

		for (const path of paths) {
			for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
				const response = await browser.request(path, { method, body: method === "DELETE" ? undefined : "{}" });
				expect({ path, method, status: response.status }).toEqual({ path, method, status: 405 });
			}
			await browser.request(path);
		}
		expect(await state()).toEqual(before);
	});
});

const FIXED_DIFF = `diff --git a/src/sum.ts b/src/sum.ts
index 1111111..5555555 100644
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -1,3 +1,4 @@
 export function sum(values: number[]): number {
-	return values.reduce((a, b) => a + b, 0);
+	let total = 0;
+	for (const v of values) total += v;
+	return total;
 }
`;

/** The calendar month (UTC) of the Instance clock, as `YYYY-MM`. */
function clockMonth(open: TestInstance): string {
	return new Date(open.clock.now()).toISOString().slice(0, 7);
}

/** The cost of the model calls of both Review roles so far. */
function reviewCost(open: TestInstance): number {
	return [...open.lens.usages, ...open.verifier.usages].reduce((sum, u) => sum + u.cost.total, 0);
}

describe.each(RUNTIMES)("Review page (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("counts the Reviews, the Findings by Severity and the average cost of one Review of a Repo in a month", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		open.lens.prices = PRICES;
		open.verifier.prices = PRICES;
		open.lens.replyWithFindings([
			{ path: "src/sum.ts", line: 2, body: "The total starts at 1." },
			{ path: "src/sum.ts", line: 3, body: "Name the loop variable value.", severity: "nit" },
		]);
		await review(open, open.forge.addPullRequest({ repo: "acme/app", number: 1 }));
		const first = reviewCost(open);
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await review(open, open.forge.addPullRequest({ repo: "acme/app", number: 2 }));
		const second = reviewCost(open) - first;
		expect(first).toBeGreaterThan(0);
		expect(second).toBeGreaterThan(0);

		const { browser } = await signIn(open, "alice");
		const month = clockMonth(open);
		const data = await browser.json(`/review?month=${month}`);
		expect(data.month).toBe(month);
		expect(data.repos).toEqual([
			{
				repo: "acme/app",
				reviews: 2,
				findings: { important: 2, nit: 1, pre_existing: 0 },
				resolved: 0,
				averageCost: expect.closeTo((first + second) / 2, 10),
			},
		]);
		const page = await browser.page(`/review?month=${month}`);
		expect(page.status).toBe(200);
		expect(page.body).toContain("acme/app");
		expect(page.body).toMatch(/<a [^>]*href="\/review"[^>]*>Reviews<\/a>/);
	});

	it("counts a Finding as resolved when a later Review resolved its thread", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		open.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } });
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 3 });
		open.lens.replyWithFindings([
			{ path: "src/sum.ts", line: 2, body: "The total starts at 1." },
			{ path: "src/sum.ts", line: 3, body: "The loop skips no value, but it hides the reduce." },
		]);
		await open.sendPullRequest("opened", pr);
		await open.reviewCompleted(pr);
		expect(open.forge.threads("acme/app", 3)).toHaveLength(2);
		// The later Review finds only the Finding on line 2 fixed, so the thread on line 3 stays open.
		open.verifier.followUps((earlier) => (earlier.line === 2 ? "fixed" : "open"));
		const pushed = open.forge.push(pr, { headSha: "fixed3".padEnd(40, "0"), diff: FIXED_DIFF });
		await open.sendPullRequest("synchronize", pushed);
		await open.reviewCompleted(pushed);
		expect(open.forge.threads("acme/app", 3).map((t) => t.resolved)).toEqual([true, false]);

		const { browser } = await signIn(open, "alice");
		const data = await browser.json(`/review?month=${clockMonth(open)}`);
		expect(data.repos).toMatchObject([{ repo: "acme/app", reviews: 2, findings: { important: 2 }, resolved: 1 }]);
	});

	it("counts only the Reviews with a cost in the average cost", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		open.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } });
		open.lens.prices = PRICES;
		open.verifier.prices = PRICES;
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 4 });
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await open.sendPullRequest("opened", pr);
		await open.reviewCompleted(pr);
		const cost = reviewCost(open);
		expect(cost).toBeGreaterThan(0);
		// An empty commit leaves the diff the same, so the second Review reuses the first one and makes no model call.
		const pushed = open.forge.push(pr, { headSha: "empty4".padEnd(40, "0") });
		await open.sendPullRequest("synchronize", pushed);
		await open.reviewCompleted(pushed);
		expect(reviewCost(open)).toBe(cost);

		const { browser } = await signIn(open, "alice");
		const data = await browser.json(`/review?month=${clockMonth(open)}`);
		expect(data.repos).toEqual([
			{ repo: "acme/app", reviews: 2, findings: { important: 1, nit: 0, pre_existing: 0 }, resolved: 0, averageCost: expect.closeTo(cost, 10) },
		]);
	});

	it("shows and counts only the Repos the signed-in person can read", async () => {
		instance = await startOn({
			config: (c) => {
				withDashboard(c);
				c.repos = ["acme/app", "acme/secret"];
			},
			env: DASHBOARD_ENV,
		});
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.addOrgMember("acme", "bob");
		open.forge.setPermission("acme/secret", "alice", "none");
		open.lens.prices = PRICES;
		open.verifier.prices = PRICES;
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await review(open, open.forge.addPullRequest({ repo: "acme/app", number: 1 }));
		const appCost = reviewCost(open);
		open.lens.replyWithFindings([
			{ path: "src/sum.ts", line: 2, body: "The total starts at 1." },
			{ path: "src/sum.ts", line: 3, body: "Name the loop variable value.", severity: "nit" },
		]);
		await review(open, open.forge.addPullRequest({ repo: "acme/secret", number: 2 }));
		const secretCost = reviewCost(open) - appCost;
		const month = clockMonth(open);
		const app = { repo: "acme/app", reviews: 1, findings: { important: 1, nit: 0, pre_existing: 0 }, resolved: 0, averageCost: expect.closeTo(appCost, 10) };

		const { browser: alice } = await signIn(open, "alice");
		expect((await alice.json(`/review?month=${month}`)).repos).toEqual([app]);
		const page = await alice.page(`/review?month=${month}`);
		expect(page.body).toContain("acme/app");
		expect(page.body).not.toContain("acme/secret");

		const { browser: bob } = await signIn(open, "bob");
		expect((await bob.json(`/review?month=${month}`)).repos).toEqual([
			app,
			{ repo: "acme/secret", reviews: 1, findings: { important: 1, nit: 1, pre_existing: 0 }, resolved: 0, averageCost: expect.closeTo(secretCost, 10) },
		]);
	});

	it("shows the Reviews of the month that the month selector names", async () => {
		const open = await startDashboard();
		open.forge.addOrgMember("acme", "alice");
		await review(open, open.forge.addPullRequest({ repo: "acme/app", number: 5 }));
		const earlier = clockMonth(open);
		// Move the Instance clock one hour into the next month (UTC).
		const start = new Date(`${earlier}-01T00:00:00Z`);
		start.setUTCMonth(start.getUTCMonth() + 1);
		open.clock.advance(start.getTime() + 3_600_000 - open.clock.now());
		open.now = new Date(open.clock.now());
		const later = clockMonth(open);
		expect(later).not.toBe(earlier);
		await review(open, open.forge.addPullRequest({ repo: "acme/app", number: 6 }));
		await review(open, open.forge.addPullRequest({ repo: "acme/app", number: 7 }));

		const { browser } = await signIn(open, "alice");
		expect((await browser.json(`/review?month=${earlier}`)).repos).toMatchObject([{ repo: "acme/app", reviews: 1 }]);
		expect((await browser.json(`/review?month=${later}`)).repos).toMatchObject([{ repo: "acme/app", reviews: 2 }]);
		const current = await browser.json("/review");
		expect(current.month).toBe(later);
		expect(current.repos).toMatchObject([{ repo: "acme/app", reviews: 2 }]);
		const page = await browser.page(`/review?month=${later}`);
		expect(page.body).toContain(monthName(later));
		// The earlier and the later month show by name, so a person sees where each link goes.
		const back = monthStep(page.body, `/review?month=${earlier}`);
		expect(back.name).toBe(`Earlier month: ${monthName(earlier)}`);
		expect(back.visible).toContain(monthName(earlier));
		// The current month (UTC) has no link to the later month, because that month has not started.
		expect(page.body).not.toContain("Later month");
		const earlierPage = await browser.page(`/review?month=${earlier}`);
		const forward = monthStep(earlierPage.body, `/review?month=${later}`);
		expect(forward.name).toBe(`Later month: ${monthName(later)}`);
		expect(forward.visible).toContain(monthName(later));
	});
});

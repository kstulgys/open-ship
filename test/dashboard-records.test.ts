// The dashboard over HTTP with Run listings that the test gives in place of the Durable runtime. These cases cover states
// that a TestInstance does not reach on its own: a Run whose payer record has a Model role and no payer, a Review that
// runs while an earlier one has Findings, connected Repos whose owner has two spellings, a Steward session that waits for
// its next event, and the month picker on the current month.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDashboard, type Dashboard } from "../src/dashboard/dashboard.ts";
import { type Json, type RunSummary, SYSTEM_CLOCK } from "../src/durable/durable.ts";
import type { RunStatus } from "../src/durable/runs.ts";
import { reviewFindingsKey } from "../src/review/result.ts";
import type { SpendTotal } from "../src/spend/spend.ts";
import { proxySignInHeader, PROXY_SECRET } from "./harness/dashboard.ts";

const NO_SPEND: SpendTotal = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 };
const NOW = Date.parse("2026-12-03T12:00:00Z");
const MINUTE = 60_000;

let server: Server | undefined;
let dashboard: Dashboard | undefined;
let dataDir: string | undefined;

afterEach(async () => {
	await dashboard?.close();
	await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
	if (dataDir) await rm(dataDir, { recursive: true, force: true });
	server = dashboard = dataDir = undefined;
});

/** A Run listing with the fields that a test does not set filled in. */
function run(fields: Partial<RunSummary> & Pick<RunSummary, "name" | "workflow">): RunSummary {
	return {
		agent: undefined,
		repo: "acme/app",
		pullRequest: 1,
		headSha: undefined,
		status: "completed",
		startedAt: NOW - 30 * MINUTE,
		endedAt: undefined,
		paidBy: undefined,
		...fields,
	};
}

/** Serve a dashboard with proxy sign-in over these Runs and records; give a function that reads a page as alice. */
async function serve(options: { repos: string[]; runs: RunSummary[]; records?: Record<string, Json> }): Promise<(path: string) => Promise<string>> {
	dataDir = await mkdtemp(join(tmpdir(), "open-ship-dashboard-"));
	const records = options.records ?? {};
	dashboard = await createDashboard({
		settings: { signIn: { kind: "proxy", secret: PROXY_SECRET }, publicUrl: undefined },
		dataDir,
		repos: options.repos,
		forge: { getPermission: async () => "read", listComments: async () => [] },
		signIn: { authorizeUrl: () => "", signIn: async () => undefined },
		runs: {
			listRuns: async () => options.runs,
			watchRun: async () => undefined,
			readRecord: async (key) => records[key] ?? null,
		},
		spend: { run: () => NO_SPEND, total: () => NO_SPEND, month: () => "2026-12" },
		log: () => {},
		clock: { ...SYSTEM_CLOCK, now: () => NOW },
	});
	const open = dashboard;
	server = createServer((req, res) => void open.handle(req, res));
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return async (path) => {
		const response = await fetch(base + path, { headers: { accept: "text/html", ...proxySignInHeader("alice", NOW) } });
		expect(response.status, path).toBe(200);
		return response.text();
	};
}

/** The text of an HTML page: no script, no tags, one space between words. */
function textOf(html: string): string {
	return html
		.replace(/<script[\s\S]*?<\/script>/g, " ")
		.replace(/<\/?time[^>]*>/g, "")
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ");
}

describe("the payer line of the Run page", () => {
	it("names no login when a Model role has no model and the payer record names no payer", async () => {
		const page = await serve({
			repos: ["acme/app"],
			runs: [run({ name: "steward-1", workflow: "openship.steward", status: "stopped", paidBy: { type: "none", role: "steward" } })],
		});
		const text = textOf(await page("/run?name=steward-1"));
		expect(text).toContain("Not paid: no AI subscription has a model for the steward role.");
		expect(text).not.toContain("@?");
	});
});

describe("the Review card of the pull request page", () => {
	it("says that a new Review runs and that the problems shown come from the earlier Review", async () => {
		const page = await serve({
			repos: ["acme/app"],
			runs: [
				run({ name: "review-new", workflow: "openship.review", status: "running", startedAt: NOW - 2 * MINUTE }),
				run({ name: "review-old", workflow: "openship.review", status: "completed", startedAt: NOW - 60 * MINUTE }),
			],
			records: {
				[reviewFindingsKey("review-old")]: [
					{ severity: "important", path: "src/sum.ts", line: 2, body: "The total starts at 1." },
					{ severity: "nit", path: "src/sum.ts", line: 9, body: "The name is not clear." },
				],
			},
		});
		const text = textOf(await page("/pulls/acme/app/1"));
		expect(text).toContain("A new Review started. The 2 problems below come from the earlier Review, which started 1 hour ago.");
		expect(text).not.toContain("The newest Review found");
	});
});

describe("the organization in the top bar with proxy sign-in", () => {
	it("is the one owner of the connected Repos in any case, as the first Repo spells it", async () => {
		const page = await serve({ repos: ["Acme/app", "acme/site", "ACME/*"], runs: [] });
		const header = /<header[\s\S]*?<\/header>/.exec(await page("/"))?.[0] ?? "";
		expect(header).toContain('<span class="organization">Acme</span>');
	});
});

describe("a Run that waits for its next event", () => {
	// The Durable runtime records a Run that waits as "waiting"; an older record can say "sleeping".
	for (const status of ["waiting", "sleeping"] as RunStatus[]) {
		it(`shows as Waiting, with no pulsing dot, when its status is ${status}`, async () => {
			const page = await serve({
				repos: ["acme/app"],
				runs: [run({ name: "steward-1", workflow: "openship.steward", status })],
			});
			for (const path of ["/", "/pulls/acme/app/1", "/run?name=steward-1"]) {
				const html = await page(path);
				const text = textOf(html);
				expect(text, path).toContain("Waiting");
				expect(text, path).not.toContain("Running");
				expect(html, path).not.toContain("badge-dot");
			}
		});
	}

	it("says on the Run page that a waiting Steward waits for the next change and can still push a fix", async () => {
		const page = await serve({
			repos: ["acme/app"],
			runs: [run({ name: "steward-1", workflow: "openship.steward", status: "waiting", paidBy: { type: "instance" } })],
		});
		const text = textOf(await page("/run?name=steward-1"));
		expect(text).toContain("The Steward of acme/app#1 is Waiting for the next change and its AI spend so far is $0.00.");
		expect(text).toContain("No fixes yet");
	});

	it("says on the Run page only that another waiting Agent is Waiting", async () => {
		const page = await serve({
			repos: ["acme/app"],
			runs: [run({ name: "review-1", workflow: "openship.review", status: "waiting", paidBy: { type: "instance" } })],
		});
		const text = textOf(await page("/run?name=review-1"));
		expect(text).toContain("The Review of acme/app#1 is Waiting and its AI spend so far is $0.00.");
	});

	it("says that a waiting Review with no problems yet waits, on the pull request page and on the Run page", async () => {
		const page = await serve({
			repos: ["acme/app"],
			runs: [run({ name: "review-1", workflow: "openship.review", status: "waiting" })],
		});
		const pull = textOf(await page("/pulls/acme/app/1"));
		expect(pull).toContain("Review waiting");
		expect(pull).toContain("The Review of this pull request waits for its next event.");
		expect(pull).not.toContain("Review running");
		const runPage = textOf(await page("/run?name=review-1"));
		expect(runPage).toContain("Review waiting");
		expect(runPage).toContain("The Review waits for its next event.");
		expect(runPage).not.toContain("Review running");
	});
});

describe("the month picker of the AI spend and Reviews pages", () => {
	for (const path of ["/spend", "/review"]) {
		it(`offers no later month on ${path} for the current month (UTC), and offers it for an earlier month`, async () => {
			const page = await serve({ repos: ["acme/app"], runs: [] });
			for (const current of [path, `${path}?month=2026-12`]) {
				const html = await page(current);
				expect(html, current).toContain(`href="${path}?month=2026-11"`);
				expect(html, current).not.toContain(`href="${path}?month=2027-01"`);
				expect(html, current).not.toContain("Later month");
			}
			const earlier = await page(`${path}?month=2026-11`);
			expect(earlier).toContain(`href="${path}?month=2026-10"`);
			expect(earlier).toContain(`href="${path}?month=2026-12"`);
		});

		it(`answers a future month on ${path} with that month, and offers only the earlier month`, async () => {
			const page = await serve({ repos: ["acme/app"], runs: [] });
			const html = await page(`${path}?month=2027-03`);
			expect(textOf(html)).toContain("March 2027");
			expect(html).toContain(`href="${path}?month=2027-02"`);
			expect(html).not.toContain(`href="${path}?month=2027-04"`);
		});
	}
});

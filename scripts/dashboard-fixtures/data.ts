// Fixture data for the dashboard fixture pages: a fixed clock, the shell of each sign-in mode, and Runs.
import type { RunSummary } from "../../src/durable/durable.ts";
import type { PageContext } from "../../src/dashboard/pages/layout.ts";
import type { RunRow } from "../../src/dashboard/pages/parts.ts";
import type { SpendTotal } from "../../src/spend/spend.ts";

/** The Instance clock of every fixture page: 3 December 2026, 15:00 UTC. */
export const NOW = Date.UTC(2026, 11, 3, 15, 0);
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The shell of a Member with GitHub sign-in and Personal sign-ins on. */
export const GITHUB: PageContext = { login: "kstulgys", organization: "pexx-me", myAiSubscription: true, signOut: true, now: NOW };
/** The shell with proxy sign-in, connected Repos of two owners (no organization) and Personal sign-ins off. */
export const PROXY: PageContext = { login: "a-very-long-github-login-name", myAiSubscription: false, signOut: false, now: NOW };

/** A Spend total: `cost` in dollars, or `null` for calls that a subscription paid for. */
export function spend(cost: number | null, totalTokens = 0): SpendTotal {
	return { input: totalTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens, cost };
}

const WORKFLOWS = { review: "openship.review", steward: "openship.steward", approvals: "openship.approvals", check: "openship.repo-config-check", classifier: "openship.classifier" } as const;

/** A Run of `agent` on a pull request, `ago` ms before NOW. */
export function run(parts: {
	agent: keyof typeof WORKFLOWS;
	repo?: string;
	pullRequest?: number;
	status?: RunSummary["status"];
	ago?: number;
	cost?: number | null;
	tokens?: number;
	name?: string;
	paidBy?: RunSummary["paidBy"];
}): RunRow {
	const repo = parts.repo ?? "pexx-me/pexx-saas";
	const pullRequest = parts.pullRequest ?? 118;
	const startedAt = NOW - (parts.ago ?? 5 * MINUTE);
	return {
		name: parts.name ?? `${repo}#${pullRequest}/${parts.agent}/6a98d4bcd201f07cee36563a2eb055e1bb5ecedc`,
		workflow: WORKFLOWS[parts.agent],
		agent: parts.agent === "review" || parts.agent === "steward" || parts.agent === "approvals" ? parts.agent : undefined,
		repo,
		pullRequest,
		headSha: "6a98d4bcd201f07cee36563a2eb055e1bb5ecedc",
		status: parts.status ?? "completed",
		startedAt,
		endedAt: startedAt + 2 * MINUTE,
		paidBy: parts.paidBy,
		spend: spend(parts.cost === undefined ? 0.4213 : parts.cost, parts.tokens ?? 115_541),
	} as RunRow;
}

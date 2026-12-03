// Fixture states of the home page (`/`).
import { renderRuns } from "../../src/dashboard/pages/pull-requests.ts";
import { DAY, GITHUB, HOUR, MINUTE, PROXY, run } from "./data.ts";
import type { Fixture } from "./fixture.ts";

const RUNS = [
	run({ agent: "approvals", ago: 2 * MINUTE, cost: 0, tokens: 0, name: "pexx-me/pexx-saas#118/approvals/6a98d4bcd201f07cee36563a2eb055e1bb5ecedc/db265530-ee14-11f1-969a-471daf11d41c" }),
	run({ agent: "review", ago: 9 * MINUTE, cost: null, tokens: 115_541 }),
	run({ agent: "steward", status: "running", ago: 9 * MINUTE, cost: 0.0042, tokens: 2_301 }),
	run({ agent: "review", repo: "pexx-me/pexx.com", pullRequest: 2928, status: "failed", ago: 3 * HOUR, cost: 0.31 }),
	run({ agent: "steward", repo: "pexx-me/pexx.com", pullRequest: 2928, status: "stopped", ago: 26 * HOUR, cost: 1.2 }),
	run({ agent: "review", repo: "pexx-me/pexx.com", pullRequest: 2911, ago: 9 * DAY, cost: 0.18 }),
];

export const fixtures: readonly Fixture[] = [
	{ page: "pull-requests", state: "runs", html: () => renderRuns(GITHUB, RUNS) },
	{ page: "pull-requests", state: "older page", html: () => renderRuns(GITHUB, RUNS, "/?before=1764730800000~x") },
	{ page: "pull-requests", state: "empty", html: () => renderRuns(GITHUB, []) },
	{ page: "pull-requests", state: "proxy sign-in", html: () => renderRuns(PROXY, RUNS.slice(0, 2)) },
];

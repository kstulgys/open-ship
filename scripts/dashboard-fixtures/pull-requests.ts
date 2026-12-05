// Fixture states of the home page (`/`): the pull requests of a page of Runs.
import { renderRuns } from "../../src/dashboard/pages/pull-requests.ts";
import { DAY, GITHUB, HOUR, MINUTE, PROXY, run } from "./data.ts";
import type { Fixture } from "./fixture.ts";

/** A Policy change Run: a Run on a push to the default branch, with no pull request. */
const POLICY_CHANGE = {
	...run({ agent: "check", ago: 5 * HOUR, cost: null, tokens: 0 }),
	name: "pexx-me/pexx-saas/policy-change/delivery-3-1796312332274",
	workflow: "openship.policy-change",
	pullRequest: undefined,
	headSha: undefined,
};

// Newest first, as the paging gives them.
const RUNS = [
	run({ agent: "approvals", ago: 2 * MINUTE, cost: 0, tokens: 0, name: "pexx-me/pexx-saas#118/approvals/6a98d4bcd201f07cee36563a2eb055e1bb5ecedc/db265530-ee14-11f1-969a-471daf11d41c" }),
	run({ agent: "classifier", ago: 3 * MINUTE, cost: 0.0021, tokens: 1_204 }),
	run({ agent: "review", ago: 9 * MINUTE, cost: null, tokens: 115_541 }),
	run({ agent: "steward", status: "running", ago: 9 * MINUTE, cost: 0.0042, tokens: 2_301 }),
	run({ agent: "review", status: "failed", ago: 40 * MINUTE, cost: 0.12 }),
	run({ agent: "review", repo: "pexx-me/pexx.com", pullRequest: 2928, status: "failed", ago: 3 * HOUR, cost: 0.31 }),
	run({ agent: "steward", repo: "pexx-me/pexx.com", pullRequest: 2936, status: "waiting", ago: 4 * HOUR, cost: 0, tokens: 0 }),
	POLICY_CHANGE,
	run({ agent: "steward", repo: "pexx-me/pexx.com", pullRequest: 2928, status: "stopped", ago: 26 * HOUR, cost: 1.2 }),
	run({ agent: "review", repo: "pexx-me/a-very-long-repository-name-for-the-phone", pullRequest: 10234, status: "waiting", ago: 2 * DAY, cost: 0.0731 }),
	run({ agent: "review", repo: "pexx-me/pexx.com", pullRequest: 2911, ago: 9 * DAY, cost: 0.18 }),
	run({ agent: "check", repo: "pexx-me/pexx.com", pullRequest: 2911, ago: 9 * DAY, cost: null, tokens: 0 }),
];

export const fixtures: readonly Fixture[] = [
	{ page: "pull-requests", state: "runs", html: () => renderRuns(GITHUB, RUNS) },
	{ page: "pull-requests", state: "older page", html: () => renderRuns(GITHUB, RUNS, "/?before=1764730800000~x") },
	{ page: "pull-requests", state: "empty", html: () => renderRuns(GITHUB, []) },
	{ page: "pull-requests", state: "proxy sign-in", html: () => renderRuns(PROXY, RUNS.slice(0, 4)) },
];

// Fixture states of the Spend page (`/spend`).
import { renderSpend } from "../../src/dashboard/pages/spend.ts";
import { GITHUB, PROXY, spend } from "./data.ts";
import type { Fixture } from "./fixture.ts";

const agents = (review: number | null, steward: number | null, approvals: number | null) => ({
	review: spend(review, review === null ? 120_000 : 80_000),
	steward: spend(steward, 40_000),
	approvals: spend(approvals, 0),
});
const REPOS = [
	{ repo: "pexx-me/pexx-saas", total: spend(3.2, 200_000), agents: agents(2.1, 1.1, 0) },
	{ repo: "pexx-me/pexx.com", total: spend(0.42, 60_000), agents: agents(0.42, 0, 0) },
];
// The tokens that the Member's own subscription paid for: each row adds up to its total.
const subscription = (review: number, steward: number) => ({ review: spend(null, review), steward: spend(null, steward), approvals: spend(0, 0) });
const MINE = {
	total: spend(null, 120_000),
	agents: subscription(80_000, 40_000),
	repos: [
		{ repo: "pexx-me/pexx-saas", total: spend(null, 100_000), agents: subscription(60_000, 40_000) },
		{ repo: "pexx-me/pexx.com", total: spend(null, 20_000), agents: subscription(20_000, 0) },
	],
};

export const fixtures: readonly Fixture[] = [
	{
		page: "spend",
		state: "with my spend",
		html: () =>
			renderSpend(GITHUB, {
				month: "2026-12",
				total: spend(3.62, 260_000),
				agents: agents(2.52, 1.1, 0),
				repos: REPOS,
				mine: MINE,
			}),
	},
	{
		page: "spend",
		state: "paid by subscription",
		html: () =>
			renderSpend(GITHUB, {
				month: "2026-11",
				total: spend(null, 1_284_310),
				agents: { review: spend(null, 1_032_000), steward: spend(null, 252_310), approvals: spend(0, 0) },
				repos: [
					{ repo: "pexx-me/pexx-saas", total: spend(null, 1_284_310), agents: { review: spend(null, 1_032_000), steward: spend(null, 252_310), approvals: spend(0, 0) } },
					{ repo: "pexx-me/pexx.com", total: spend(0, 0), agents: agents(0, 0, 0) },
				],
				mine: { total: spend(0, 0), agents: agents(0, 0, 0), repos: [] },
			}),
	},
	{ page: "spend", state: "proxy sign-in", html: () => renderSpend(PROXY, { month: "2026-12", total: spend(3.62, 260_000), agents: agents(2.52, 1.1, 0), repos: REPOS }) },
	{ page: "spend", state: "no repos", html: () => renderSpend(PROXY, { month: "2026-11", total: spend(0, 0), agents: agents(0, 0, 0), repos: [] }) },
];

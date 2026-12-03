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
				mine: { total: spend(null, 120_000), agents: agents(null, null, null), repos: REPOS },
			}),
	},
	{ page: "spend", state: "empty month", html: () => renderSpend(PROXY, { month: "2026-11", total: spend(0, 0), agents: agents(0, 0, 0), repos: [] }) },
];

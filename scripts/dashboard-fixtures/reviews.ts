// Fixture states of the Review page (`/review`).
import { renderReview } from "../../src/dashboard/pages/reviews.ts";
import { GITHUB } from "./data.ts";
import type { Fixture } from "./fixture.ts";

export const fixtures: readonly Fixture[] = [
	{
		page: "reviews",
		state: "two repos",
		html: () =>
			renderReview(GITHUB, {
				month: "2026-12",
				repos: [
					{ repo: "pexx-me/pexx-saas", reviews: 14, findings: { important: 9, nit: 21, pre_existing: 2 }, resolved: 6, averageCost: 0.3821 },
					{ repo: "pexx-me/pexx.com", reviews: 3, findings: { important: 0, nit: 4, pre_existing: 0 }, resolved: 0, averageCost: null },
				],
			}),
	},
	{
		page: "reviews",
		state: "no reviews this month",
		html: () =>
			renderReview(GITHUB, {
				month: "2026-12",
				repos: [{ repo: "pexx-me/pexx-saas", reviews: 0, findings: { important: 0, nit: 0, pre_existing: 0 }, resolved: 0, averageCost: null }],
			}),
	},
	{ page: "reviews", state: "no repos", html: () => renderReview(GITHUB, { month: "2026-12", repos: [] }) },
];

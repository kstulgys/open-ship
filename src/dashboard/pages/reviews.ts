// The Reviews page (`/review`): the Review numbers of one month in the Repos that the person can read, as totals and
// by Repo.
import { SEVERITIES, SEVERITY_LABELS, type Severity } from "../../review/findings.ts";
import { escapeHtml } from "../../shared/html.ts";
import { layout, type PageContext } from "./layout.ts";
import { card, dollars, emptyState, monthName, monthPageHeader, table } from "./parts.ts";

/** The Review numbers of one Repo in one month. */
export interface ReviewStats {
	readonly repo: string;
	/** The Reviews that started in the month. */
	readonly reviews: number;
	/** The Findings that these Reviews posted, by Severity. */
	readonly findings: Readonly<Record<Severity, number>>;
	/** The Finding threads of earlier Reviews that these Reviews resolved. */
	readonly resolved: number;
	/** The average cost in US dollars of one Review with a cost; `null` when no Review has a cost. */
	readonly averageCost: number | null;
}

export function renderReview(context: PageContext, data: { month: string; repos: readonly ReviewStats[] }): string {
	const month = monthName(data.month);
	const header = monthPageHeader({
		title: "Reviews",
		description: "What the Review found in the Repos you can read.",
		path: "/review",
		month: data.month,
		now: context.now,
	});
	const reviews = data.repos.reduce((n, r) => n + r.reviews, 0);
	const body =
		data.repos.length === 0
			? card({ body: emptyState({ title: "No Repos to show", description: "You cannot read a connected Repo." }) })
			: reviews === 0
				? card({
						body: emptyState({
							icon: "git-pull-request",
							title: `No Reviews in ${month}`,
							description: "No Review started in this month in the Repos you can read.",
						}),
					})
				: reviewTotals(month, data.repos, reviews);
	return layout(context, { title: `Reviews, ${month}`, nav: "reviews", header, body });
}

/** The totals of the month as large numbers, then the table by Repo. */
function reviewTotals(month: string, repos: readonly ReviewStats[], reviews: number): string {
	const found = repos.reduce((n, r) => n + SEVERITIES.reduce((m, s) => m + r.findings[s], 0), 0);
	const resolved = repos.reduce((n, r) => n + r.resolved, 0);
	const stat = (label: string, value: number) => `<div><dt>${label}</dt><dd class="stat-value">${value}</dd></div>`;
	const columns = [
		{ label: "Repo" },
		{ label: "Reviews", numeric: true },
		...SEVERITIES.map((s) => ({ label: SEVERITY_LABELS[s], numeric: true })),
		{ label: "Resolved later", numeric: true },
		{ label: "Average cost", numeric: true },
	];
	const rows = repos.map((r) => [
		escapeHtml(r.repo),
		String(r.reviews),
		...SEVERITIES.map((s) => String(r.findings[s])),
		String(r.resolved),
		r.averageCost === null ? '<span class="muted">No cost</span>' : dollars(r.averageCost),
	]);
	return card({
		title: `Reviews in ${month}`,
		description: "A Review counts in the month when it started (UTC).",
		body: `<dl class="stats">${stat("Reviews", reviews)}${stat("Problems found", found)}${stat("Resolved by a later Review", resolved)}</dl>`,
		table: table(columns, rows),
		footer: `<p class="muted">Resolved later counts the problems of earlier Reviews that a Review of this month found fixed. The average cost leaves out a reused Review and a Review that an AI subscription paid for, because they have no cost.</p>`,
	});
}

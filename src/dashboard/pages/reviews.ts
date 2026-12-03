// The Review page (`/review`): the Review numbers of each Repo that the person can read, in one month.
import { SEVERITIES, SEVERITY_LABELS, type Severity } from "../../review/findings.ts";
import { layout, type PageContext } from "./layout.ts";
import { card, dollars, emptyState, escapeHtml, monthLinks, table } from "./parts.ts";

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
	const columns = [
		{ label: "Repo" },
		{ label: "Reviews", numeric: true },
		...SEVERITIES.map((s) => ({ label: SEVERITY_LABELS[s], numeric: true })),
		{ label: "Resolved by a later Review", numeric: true },
		{ label: "Average cost of one Review", numeric: true },
	];
	const rows = data.repos.map((r) => [
		escapeHtml(r.repo),
		String(r.reviews),
		...SEVERITIES.map((s) => String(r.findings[s])),
		String(r.resolved),
		r.averageCost === null ? '<span class="muted">no cost</span>' : dollars(r.averageCost),
	]);
	const description = `The Reviews that started in ${escapeHtml(data.month)} (UTC), in the Repos you can read. "Resolved by a later Review" counts the Finding threads of earlier Reviews that these Reviews resolved. The average cost counts only the Reviews with a cost: a reused Review and a Review that a Personal or Subscription sign-in paid for in full have none.`;
	const body =
		data.repos.length === 0
			? card({ body: emptyState({ title: "No Repos to show", description: "You cannot read a connected Repo." }) })
			: card({ title: "Reviews by Repo", description, table: table(columns, rows) });
	return layout(context, { title: `Review ${data.month}`, nav: "reviews", body: `${monthLinks("/review", data.month)}${body}` });
}

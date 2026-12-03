// The home page (`/`): the pull requests of the current page of Runs, one row each, newest activity first. Each row
// shows the Repo, the pull request number with a link to GitHub, a badge for each Agent that ran, the AI spend and the
// time of the newest activity. A Run with no pull request is a row of its own. The paging stays by Runs.
import type { SpendTotal } from "../../spend/spend.ts";
import { layout, type PageContext } from "./layout.ts";
import {
	agentBadge,
	agentName,
	card,
	emptyState,
	escapeHtml,
	githubPullUrl,
	icon,
	pullHref,
	runHref,
	type RunRow,
	table,
	timeTag,
	usd,
} from "./parts.ts";

/** The Agents that get a badge on a row, in the order of the badges. The Repo config check and the Classifier do not. */
const BADGE_WORKFLOWS = ["openship.review", "openship.steward", "openship.approvals"] as const;

/** One row: the Runs of one pull request, or one Run with no pull request. `runs` is newest first. */
interface PullRow {
	readonly repo: string | undefined;
	readonly pullRequest: number | undefined;
	readonly runs: RunRow[];
}

/** The time of the newest activity of a Run: its end, or its start while it runs. */
function activityOf(run: RunRow): number {
	return Math.max(run.startedAt ?? 0, run.endedAt ?? 0);
}

/** The Runs grouped by pull request, newest activity first. `runs` comes newest first, as the paging gives it. */
function pullRows(runs: readonly RunRow[]): PullRow[] {
	const rows: PullRow[] = [];
	const byPull = new Map<string, PullRow>();
	for (const run of runs) {
		if (run.repo === undefined || run.pullRequest === undefined) {
			rows.push({ repo: run.repo, pullRequest: undefined, runs: [run] });
			continue;
		}
		const key = `${run.repo.toLowerCase()}#${run.pullRequest}`;
		const row = byPull.get(key);
		if (row) row.runs.push(run);
		else {
			const added = { repo: run.repo, pullRequest: run.pullRequest, runs: [run] };
			byPull.set(key, added);
			rows.push(added);
		}
	}
	const newest = (row: PullRow) => Math.max(...row.runs.map(activityOf));
	return rows.sort((a, b) => newest(b) - newest(a));
}

/** The AI spend of several Runs: the tokens added up, and the cost of the Runs that have one (`null` when none has). */
function spendOf(runs: readonly RunRow[]): SpendTotal {
	const costs = runs.map((r) => r.spend.cost).filter((c): c is number => c !== null);
	const sum = (pick: (s: SpendTotal) => number) => runs.reduce((total, r) => total + pick(r.spend), 0);
	return {
		input: sum((s) => s.input),
		output: sum((s) => s.output),
		cacheRead: sum((s) => s.cacheRead),
		cacheWrite: sum((s) => s.cacheWrite),
		totalTokens: sum((s) => s.totalTokens),
		cost: costs.length === 0 ? null : costs.reduce((a, b) => a + b, 0),
	};
}

/** The first cell: a link that opens the row (the pull request page, or the Run page), and the link to GitHub. */
function pullCell(row: PullRow): string {
	const repo = escapeHtml(row.repo ?? "No Repo");
	if (row.pullRequest === undefined || row.repo === undefined) {
		return `<div class="pull-cell"><a class="row-link" href="${runHref(row.runs[0]!.name)}">${repo}</a><span class="muted">No pull request</span></div>`;
	}
	const number = row.pullRequest;
	const github = `<a class="prose-link pull-number" href="${githubPullUrl(row.repo, number)}" target="_blank" rel="noopener noreferrer">#${number}${icon("external-link")}<span class="sr-only"> on GitHub (opens in a new tab)</span></a>`;
	return `<div class="pull-cell"><a class="row-link" href="${pullHref(row.repo, number)}">${repo}<span class="sr-only">, pull request #${number}</span></a>${github}</div>`;
}

/** A badge for each Agent that ran: the status of its newest Run. A row with no pull request shows its one Run. */
function badgesCell(row: PullRow): string {
	if (row.pullRequest === undefined) return `<div class="agent-badges">${agentBadge(agentName(row.runs[0]!), row.runs[0]!.status)}</div>`;
	const badges = BADGE_WORKFLOWS.flatMap((workflow) => {
		const newest = row.runs.find((r) => r.workflow === workflow);
		return newest ? [agentBadge(agentName(newest), newest.status)] : [];
	});
	return badges.length > 0 ? `<div class="agent-badges">${badges.join("")}</div>` : "";
}

/** The newest activity of a row, as a relative time. */
function timeCell(context: PageContext, row: PullRow): string {
	const newest = Math.max(...row.runs.map(activityOf));
	return timeTag(newest > 0 ? newest : undefined, context.now);
}

/** `next`: the path of the next page of older Runs, or `null` on the last page. */
export function renderRuns(context: PageContext, runs: readonly RunRow[], next: string | null = null): string {
	const rows = pullRows(runs);
	const list = table(
		[{ label: "Pull request" }, { label: "Agents" }, { label: "AI spend", numeric: true }, { label: "Last activity", numeric: true }],
		rows.map((row) => [pullCell(row), badgesCell(row), usd(spendOf(row.runs)), timeCell(context, row)]),
	);
	const empty = emptyState({
		icon: "git-pull-request",
		title: "No pull requests yet",
		description: "Open a pull request in a connected Repo. Open Ship reviews it, and the pull request shows here.",
	});
	const body =
		rows.length > 0
			? card({
					title: "Activity",
					description: "The newest activity is first. Open a row to see the problems found, the fixes and all Runs.",
					table: list,
				})
			: card({ body: empty });
	const more = next === null ? "" : `<p class="pager"><a href="${escapeHtml(next)}">Older</a></p>`;
	return layout(context, {
		title: "Pull requests",
		nav: "pulls",
		description: "What Open Ship did on each pull request in your Repos.",
		body: body + more,
	});
}

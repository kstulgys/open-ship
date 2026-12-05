// The page of one pull request (`/pulls/<owner>/<repo>/<number>`), as a story: the Spend and a link to GitHub at the
// top, then the Findings of the newest Review by Severity, then the Steward pushes, then all the Runs of the pull request.
import type { Json } from "../../shared/json.ts";
import type { SpendTotal } from "../../spend/spend.ts";
import { escapeHtml } from "../../shared/html.ts";
import { layout, type PageContext } from "./layout.ts";
import {
	agentName,
	card,
	dollarsOrSubscription,
	emptyState,
	findingGroups,
	findingViews,
	githubPullUrl,
	icon,
	isUnfinished,
	isWaiting,
	linkButton,
	paidBySubscription,
	problemCount,
	relativeTime,
	runHref,
	type RunRow,
	type StewardPush,
	statusBadge,
	stewardFixesCard,
	table,
	timeTag,
	viewRunButton,
} from "./parts.ts";
import { RunKind } from "../../runs/kinds.ts";

export interface PullPageData {
	repo: string;
	pullRequest: number;
	runs: readonly RunRow[];
	findings: readonly { run: string; findings: Json }[];
	pushes: readonly StewardPush[];
	spend: SpendTotal;
}

/** The Spend of the pull request: one large number, or "Paid by subscription". */
function spendCard(total: SpendTotal): string {
	const note = paidBySubscription(total)
		? "An AI subscription paid for the AI calls of this pull request, so they have no dollar cost."
		: total.totalTokens === 0
			? "Open Ship made no AI calls for this pull request yet."
			: "What Open Ship spent on AI for this pull request.";
	return card({
		title: "AI spend",
		description: note,
		body: `<p class="stat"><span class="stat-value">${dollarsOrSubscription(total)}</span></p>`,
	});
}

/** The Review card: the Findings of the newest Review that recorded them, and the earlier Reviews folded. */
function reviewCard(data: PullPageData, now: number): string {
	const startedAt = (name: string) => data.runs.find((r) => r.name === name)?.startedAt;
	const reviews = [...data.findings].sort((a, b) => (startedAt(b.run) ?? 0) - (startedAt(a.run) ?? 0));
	const [newest, ...earlier] = reviews;
	// A Review that is not over: it works now, or it waits for its next event.
	const unfinishedReviews = data.runs.filter((r) => r.kind === RunKind.review && isUnfinished(r.status));
	if (!newest && unfinishedReviews.length > 0)
		return card({
			title: "Review",
			body: unfinishedReviews.every((r) => isWaiting(r.status))
				? emptyState({
						icon: "search",
						title: "Review waiting",
						description: "The Review of this pull request waits for its next event. When the Review ends, the problems that it found show here.",
					})
				: emptyState({
						icon: "search",
						title: "Review running",
						description: "Open Ship reviews this pull request now. When the Review ends, the problems that it found show here.",
					}),
		});
	if (!newest)
		return card({
			title: "Review",
			body: emptyState({
				icon: "search",
				title: "No Review yet",
				description: "When a Review of this pull request ends, the problems that it found show here.",
			}),
		});
	const when = (name: string) => {
		const at = startedAt(name);
		return at === undefined ? "" : ` ${timeTag(at, now)}`;
	};
	const problems = (run: string, findings: Json) => {
		const views = findingViews(findings);
		if (views.length > 0) return findingGroups(views);
		return Array.isArray(findings)
			? emptyState({ icon: "check", title: "No problems found", description: "This Review found no problems in the pull request." })
			: `<p class="muted">This Review recorded no problems in a form that the dashboard can read. <a class="prose-link" href="${runHref(run)}">Open the Run</a> to see its activity.</p>`;
	};
	const count = findingViews(newest.findings).length;
	// A Review that is not over and started after the shown one: its problems are not known yet, so the shown ones are older.
	const newer = unfinishedReviews.some((r) => r.name !== newest.run && (r.startedAt ?? 0) > (startedAt(newest.run) ?? 0));
	const description = newer
		? count === 0
			? `A new Review started. The earlier Review, which started${when(newest.run)}, found no problems.`
			: `A new Review started. The ${problemCount(count)} below come from the earlier Review, which started${when(newest.run)}.`
		: count === 0
			? `The newest Review started${when(newest.run)}.`
			: `The newest Review found ${problemCount(count)}. It started${when(newest.run)}.`;
	const older =
		earlier.length === 0
			? ""
			: `<details class="fold earlier-reviews"><summary>Earlier Reviews (${earlier.length})</summary><div class="stack">${earlier
					.map(
						(r) =>
							`<section class="earlier-review"><div class="item-header"><h3 class="section-title">Review${
								startedAt(r.run) === undefined ? "" : `, ${escapeHtml(relativeTime(startedAt(r.run)!, now))}`
							}</h3>${viewRunButton(r.run)}</div>${problems(r.run, r.findings)}</section>`,
					)
					.join("")}</div></details>`;
	return card({
		title: "Review",
		description,
		action: viewRunButton(newest.run),
		body: `${problems(newest.run, newest.findings)}${older}`,
	});
}

/** All the Runs of the pull request: Agent, status, start time and Spend, each with a link to its Run page. */
function runsCard(runs: readonly RunRow[], now: number): string {
	if (runs.length === 0)
		return card({
			title: "Runs",
			body: emptyState({ icon: "inbox", title: "No Runs yet", description: "No Agent has run on this pull request." }),
		});
	return card({
		title: "Runs",
		description: "Each time an Agent ran on this pull request. Open a Run to see what it did.",
		table: table(
			[{ label: "Agent" }, { label: "Status" }, { label: "Started" }, { label: "AI spend", numeric: true }],
			runs.map((r) => [
				`<a class="prose-link" href="${runHref(r.name)}">${escapeHtml(agentName(r))}<span class="sr-only"> Run${
					r.startedAt === undefined ? "" : `, started ${relativeTime(r.startedAt, now)}`
				}</span></a>`,
				statusBadge(r.status),
				timeTag(r.startedAt, now),
				dollarsOrSubscription(r.spend),
			]),
		),
	});
}

export function renderPull(context: PageContext, data: PullPageData): string {
	const header = `<div class="pull-header"><div class="page-header"><a class="pull-back" href="/">${icon("arrow-left")}Pull requests</a><h1 class="page-title">${escapeHtml(
		data.repo,
	)} <span class="pull-number">#${data.pullRequest}</span></h1></div><div class="actions">${linkButton("Open on GitHub", githubPullUrl(data.repo, data.pullRequest), { external: true })}</div></div>`;
	return layout(context, {
		title: `${data.repo}#${data.pullRequest}`,
		nav: "pulls",
		header,
		body: `${spendCard(data.spend)}${reviewCard(data, context.now)}${stewardFixesCard({ repo: data.repo, pushes: data.pushes, canStillPush: true, runLinks: true })}${runsCard(data.runs, context.now)}`,
	});
}

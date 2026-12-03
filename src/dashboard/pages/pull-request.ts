// The page of one pull request (`/pulls/<owner>/<repo>/<number>`), as a story: the AI spend and a link to GitHub at the
// top, then the Findings of the newest Review by Severity, then the Steward pushes, then all the Runs of the pull request.
import type { Json } from "../../durable/durable.ts";
import type { SpendTotal } from "../../spend/spend.ts";
import { layout, type PageContext } from "./layout.ts";
import {
	agentName,
	buttonClass,
	card,
	emptyState,
	escapeHtml,
	findingGroups,
	findingViews,
	githubPullUrl,
	icon,
	isRunning,
	linkButton,
	problemCount,
	pushList,
	relativeTime,
	runHref,
	type RunRow,
	statusBadge,
	table,
	timeTag,
	usd,
} from "./parts.ts";

export interface PullPageData {
	repo: string;
	pullRequest: number;
	runs: readonly RunRow[];
	findings: readonly { run: string; findings: Json }[];
	pushes: readonly { run: string; sha: string; comment: string }[];
	spend: SpendTotal;
}

/** A link to the Run page, as a small button. */
function runLink(name: string): string {
	return `<a class="${buttonClass("ghost", "sm")}" href="${runHref(name)}">View Run${icon("arrow-right")}</a>`;
}

/** The AI spend of the pull request: one large number, or "Paid by subscription". */
function spendCard(total: SpendTotal): string {
	const note =
		total.cost === null && total.totalTokens > 0
			? "An AI subscription paid for the AI calls of this pull request, so they have no dollar cost."
			: total.totalTokens === 0
				? "Open Ship made no AI calls for this pull request yet."
				: "What Open Ship spent on AI for this pull request.";
	return card({
		title: "AI spend",
		description: note,
		body: `<p class="stat"><span class="stat-value">${usd(total)}</span></p>`,
	});
}

/** The Review card: the Findings of the newest Review that recorded them, and the earlier Reviews folded. */
function reviewCard(data: PullPageData, now: number): string {
	const startedAt = (name: string) => data.runs.find((r) => r.name === name)?.startedAt;
	const reviews = [...data.findings].sort((a, b) => (startedAt(b.run) ?? 0) - (startedAt(a.run) ?? 0));
	const [newest, ...earlier] = reviews;
	const runningReviews = data.runs.filter((r) => r.workflow === "openship.review" && isRunning(r.status));
	const running = runningReviews.length > 0;
	if (!newest && running)
		return card({
			title: "Review",
			body: emptyState({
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
	// A Review that runs now and started after the shown one: its problems are not known yet, so the shown ones are older.
	const newer = runningReviews.some((r) => r.name !== newest.run && (r.startedAt ?? 0) > (startedAt(newest.run) ?? 0));
	const description = newer
		? count === 0
			? `A new Review is running. The earlier Review, which started${when(newest.run)}, found no problems.`
			: `A new Review is running. The ${problemCount(count)} below come from the earlier Review, which started${when(newest.run)}.`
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
							}</h3>${runLink(r.run)}</div>${problems(r.run, r.findings)}</section>`,
					)
					.join("")}</div></details>`;
	return card({
		title: "Review",
		description,
		action: runLink(newest.run),
		body: `${problems(newest.run, newest.findings)}${older}`,
	});
}

/** The Steward pushes, each with its short commit, its comment and a link to its Run. */
function pushesCard(data: PullPageData): string {
	if (data.pushes.length === 0)
		return card({
			title: "Steward fixes",
			body: emptyState({
				icon: "git-pull-request",
				title: "No fixes yet",
				description: "When the Steward pushes a fix to this pull request, the fix shows here.",
			}),
		});
	return card({
		title: "Steward fixes",
		description: `The Steward pushed ${data.pushes.length === 1 ? "1 fix" : `${data.pushes.length} fixes`} to this pull request.`,
		body: pushList(data.repo, data.pushes, (p) => runLink(p.run)),
	});
}

/** All the Runs of the pull request: Agent, status, start time and AI spend, each with a link to its Run page. */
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
				usd(r.spend),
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
		body: `${spendCard(data.spend)}${reviewCard(data, context.now)}${pushesCard(data)}${runsCard(data.runs, context.now)}`,
	});
}

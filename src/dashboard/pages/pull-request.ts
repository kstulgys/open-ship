// The page of one pull request (`/pulls/<owner>/<repo>/<number>`), as a story: the AI spend and a link to GitHub at the
// top, then the Findings of the newest Review by Severity, then the Steward pushes, then all the Runs of the pull request.
import type { Json } from "../../durable/durable.ts";
import { SEVERITIES, SEVERITY_LABELS, type Severity } from "../../review/findings.ts";
import type { SpendTotal } from "../../spend/spend.ts";
import { layout, type PageContext } from "./layout.ts";
import {
	agentName,
	buttonClass,
	card,
	emptyState,
	escapeHtml,
	githubPullUrl,
	icon,
	linkButton,
	relativeTime,
	runHref,
	type RunRow,
	statusBadge,
	statusWord,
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

/** One Finding as the Review recorded it. Each field can be missing in an old or damaged record. */
interface FindingView {
	severity: string;
	where: string;
	body: string;
}

function findingViews(findings: Json): FindingView[] {
	if (!Array.isArray(findings)) return [];
	return findings.map((f) => {
		const finding = (f ?? {}) as Record<string, Json>;
		const path = String(finding.path ?? "");
		return {
			severity: String(finding.severity ?? ""),
			where: finding.line === undefined || finding.line === null ? path : `${path}:${finding.line}`,
			body: String(finding.body ?? ""),
		};
	});
}

/** The label of a Severity, as the Review posts it ("Important"); an unknown Severity shows as it is. */
function severityLabel(severity: string): string {
	return SEVERITY_LABELS[severity as Severity] ?? severity;
}

/** The Findings of one Review, grouped by Severity: Important first, then Nit, then Pre-existing, then any other. */
function findingGroups(findings: readonly FindingView[]): string {
	const known: readonly string[] = SEVERITIES;
	const order = [...known, ...new Set(findings.map((f) => f.severity).filter((s) => !known.includes(s)))];
	return `<div class="finding-groups">${order
		.map((severity) => {
			const group = findings.filter((f) => f.severity === severity);
			if (group.length === 0) return "";
			const count = `${group.length}<span class="sr-only"> ${group.length === 1 ? "problem" : "problems"}</span>`;
			const items = group
				.map(
					(f) =>
						`<li class="finding"><p class="finding-where mono">${escapeHtml(f.where)}</p><p class="finding-text">${escapeHtml(f.body)}</p></li>`,
				)
				.join("");
			return `<section class="finding-group"><h3 class="finding-group-title">${escapeHtml(severityLabel(severity))}<span class="badge badge-secondary">${count}</span></h3><ul class="finding-list">${items}</ul></section>`;
		})
		.join("")}</div>`;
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
		body: `<div class="stack"><p class="pull-spend">${usd(total)}</p><p class="muted">${note}</p></div>`,
	});
}

/** The Review card: the Findings of the newest Review that recorded them, and the earlier Reviews folded. */
function reviewCard(data: PullPageData, now: number): string {
	const startedAt = (name: string) => data.runs.find((r) => r.name === name)?.startedAt;
	const reviews = [...data.findings].sort((a, b) => (startedAt(b.run) ?? 0) - (startedAt(a.run) ?? 0));
	const [newest, ...earlier] = reviews;
	const running = data.runs.some((r) => r.workflow === "openship.review" && statusWord(r.status) === "Running");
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
	const description =
		count === 0
			? `The newest Review started${when(newest.run)}.`
			: `The newest Review found ${count === 1 ? "1 problem" : `${count} problems`}. It started${when(newest.run)}.`;
	const older =
		earlier.length === 0
			? ""
			: `<details class="fold earlier-reviews"><summary>Earlier Reviews (${earlier.length})</summary><div class="stack">${earlier
					.map(
						(r) =>
							`<section class="earlier-review"><div class="earlier-review-header"><h3 class="section-title">Review${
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
	const commitUrl = (sha: string) => `https://github.com/${data.repo.split("/").map(encodeURIComponent).join("/")}/commit/${encodeURIComponent(sha)}`;
	const items = data.pushes
		.map(
			(p) =>
				`<li class="push"><div class="push-header"><a class="prose-link mono" href="${commitUrl(p.sha)}" target="_blank" rel="noopener noreferrer"><code>${escapeHtml(
					p.sha.slice(0, 12),
				)}</code><span class="sr-only"> (opens GitHub in a new tab)</span></a>${runLink(p.run)}</div><pre class="code-block">${escapeHtml(p.comment)}</pre></li>`,
		)
		.join("");
	return card({
		title: "Steward fixes",
		description: `The Steward pushed ${data.pushes.length === 1 ? "1 fix" : `${data.pushes.length} fixes`} to this pull request.`,
		body: `<ul class="push-list">${items}</ul>`,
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

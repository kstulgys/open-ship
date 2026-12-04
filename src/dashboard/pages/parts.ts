// The shared parts of the dashboard pages: each returns escaped HTML with the classes of the dashboard stylesheet
// (src/dashboard/assets/dashboard.css), which copies the shadcn base-nova component of the same name. A page module
// builds its page from these parts; a value from a Run, the Forge or a model goes through escapeHtml first.
import type { Json } from "../../runs/workflow.ts";
import type { RunSummary } from "../../runs/views.ts";
import { SEVERITIES, SEVERITY_LABELS, type Severity } from "../../review/findings.ts";
import { escapeHtml } from "../../shared/html.ts";
import { monthOf, type SpendAgent, type SpendTotal } from "../../spend/spend.ts";

/** A Run with its Spend, as the pages list it. */
export type RunRow = RunSummary & { spend: SpendTotal };

// Icons: lucide paths, drawn with the current text colour.
const ICON_PATHS = {
	"log-out": '<path d="m16 17 5-5-5-5"/><path d="M21 12H9"/><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>',
	"log-in": '<path d="m10 17 5-5-5-5"/><path d="M15 12H3"/><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/>',
	"circle-alert": '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
	"circle-help": '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
	"user-x": '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="17" x2="22" y1="8" y2="13"/><line x1="22" x2="17" y1="8" y2="13"/>',
	lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
	search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
	inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
	"external-link": '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
	"arrow-left": '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
	"arrow-right": '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
	"chevron-left": '<path d="m15 18-6-6 6-6"/>',
	"chevron-right": '<path d="m9 18 6-6-6-6"/>',
	"git-pull-request": '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" x2="6" y1="9" y2="21"/>',
	"triangle-alert": '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
	check: '<path d="M20 6 9 17l-5-5"/>',
} as const;

export type IconName = keyof typeof ICON_PATHS;

/** An icon for decoration: hidden from screen readers, so the text next to it carries the meaning. */
export function icon(name: IconName): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICON_PATHS[name]}</svg>`;
}

export type ButtonVariant = "primary" | "outline" | "ghost" | "destructive";

/** The classes of a button: put them on a `<button>` or an `<a>`. */
export function buttonClass(variant: ButtonVariant = "primary", size: "default" | "sm" = "default"): string {
	return `button button-${variant}${size === "sm" ? " button-sm" : ""}`;
}

/** A link that looks like a button. `external` opens a page of another site in a new tab, with an icon that says so. */
export function linkButton(
	label: string,
	href: string,
	options: { variant?: ButtonVariant; icon?: IconName; external?: boolean } = {},
): string {
	const target = options.external ? ' target="_blank" rel="noopener noreferrer"' : "";
	const start = options.icon ? icon(options.icon) : "";
	const end = options.external ? `${icon("external-link")}<span class="sr-only"> (opens in a new tab)</span>` : "";
	return `<a class="${buttonClass(options.variant)}" href="${escapeHtml(href)}"${target}>${start}${escapeHtml(label)}${end}</a>`;
}

export type BadgeVariant = "default" | "secondary" | "outline" | "destructive";

/** A badge: a short state word in a pill. `dot` adds a dot before the word, for a state that still changes. */
export function badge(text: string, variant: BadgeVariant = "secondary", dot = false): string {
	return `<span class="badge badge-${variant}">${dot ? '<span class="badge-dot" aria-hidden="true"></span>' : ""}${escapeHtml(text)}</span>`;
}

/**
 * The status words of a Run, in plain words. "Running" means that the Agent works now, so it has the pulsing dot. A Run
 * that waits (sleeps) for its next event is "Waiting", with no dot. Any other status shows as it is.
 */
const STATUS_WORDS: Readonly<Record<string, { word: string; variant: BadgeVariant; dot?: boolean }>> = {
	completed: { word: "Done", variant: "secondary" },
	running: { word: "Running", variant: "outline", dot: true },
	waiting: { word: "Waiting", variant: "outline" },
	sleeping: { word: "Waiting", variant: "outline" },
	failed: { word: "Failed", variant: "destructive" },
	stopped: { word: "Stopped", variant: "outline" },
	aborted: { word: "Stopped", variant: "outline" },
};

/**
 * Whether a Run is not over: the Agent works now, or the Run waits (sleeps) for its next event. Its Spend can still
 * grow, and its records are not all written. The status badge says "Running" or "Waiting".
 */
export function isUnfinished(status: string): boolean {
	return status === "running" || isWaiting(status);
}

/** Whether a Run waits (sleeps) for its next event: the Agent does not work now. The status badge says "Waiting". */
export function isWaiting(status: string): boolean {
	return status === "waiting" || status === "sleeping";
}

/**
 * The status of a Run as its badge shows it: the word (Done, Running, Waiting, Failed or Stopped), the badge variant
 * and the dot of a state that still changes. Any other status shows as it is. Each status badge reads its look here.
 */
export function statusLook(status: string): { word: string; variant: BadgeVariant; dot: boolean } {
	const known = STATUS_WORDS[status];
	return known ? { word: known.word, variant: known.variant, dot: known.dot === true } : { word: status, variant: "outline", dot: false };
}

/** The status of a Run as a badge. */
export function statusBadge(status: string): string {
	const look = statusLook(status);
	return badge(look.word, look.variant, look.dot);
}

/** The status of the newest Run of an Agent as a badge: "Review: Done". */
export function agentBadge(agent: string, status: string): string {
	const look = statusLook(status);
	const dot = look.dot ? '<span class="badge-dot" aria-hidden="true"></span>' : "";
	return `<span class="badge badge-${look.variant} agent-badge">${dot}<span class="badge-agent">${escapeHtml(agent)}</span><span class="sr-only">:</span> ${escapeHtml(look.word)}</span>`;
}

const AGENT_NAMES: Readonly<Record<string, string>> = {
	"openship.review": "Review",
	"openship.steward": "Steward",
	"openship.repo-config-check": "Repo config check",
	"openship.approvals": "Approvals",
	"openship.classifier": "Classifier",
	"openship.policy-change": "Policy change",
	"openship.merge-queue-stamp": "Merge queue stamp",
};

/** The name of the Agent of a Run, as GitHub shows it. */
export function agentName(run: Pick<RunSummary, "workflow">): string {
	return AGENT_NAMES[run.workflow] ?? run.workflow;
}

/** The name of an Agent of the Spend ledger ("review"), as GitHub shows it ("Review"). */
export function spendAgentName(agent: SpendAgent | string): string {
	return AGENT_NAMES[`openship.${agent}`] ?? agent;
}

/** A Repo (`owner/name`) as a URL path, each part encoded. */
function repoPath(repo: string): string {
	return repo.split("/").map(encodeURIComponent).join("/");
}

/** The dashboard page of a pull request. */
export function pullHref(repo: string, number: number): string {
	return `/pulls/${repoPath(repo)}/${number}`;
}

/** The pull request on GitHub. */
export function githubPullUrl(repo: string, number: number): string {
	return `https://github.com/${repoPath(repo)}/pull/${number}`;
}

/** A commit on GitHub. */
export function githubCommitUrl(repo: string, sha: string): string {
	return `https://github.com/${repoPath(repo)}/commit/${encodeURIComponent(sha)}`;
}

/** The dashboard page of a Run. */
export function runHref(name: string): string {
	return `/run?name=${encodeURIComponent(name)}`;
}

/** A dollar amount: two decimals, or four under one cent. */
export function dollars(cost: number): string {
	return cost > 0 && cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

/** Whether a subscription paid for the calls of a Spend total: they have tokens and no cost. */
export function paidBySubscription(total: SpendTotal): boolean {
	return total.cost === null && total.totalTokens > 0;
}

/** A Spend total as the pages show it: dollars, or "Paid by subscription" when a subscription paid for the calls. */
export function dollarsOrSubscription(total: SpendTotal): string {
	if (paidBySubscription(total)) return "Paid by subscription";
	return dollars(total.cost ?? 0);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

/** A time in UTC to the minute: "2026-12-02 05:54 UTC". */
export function utcTime(ms: number): string {
	return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** A time relative to `now`: "just now", "5 minutes ago", "3 hours ago", "yesterday", then the date ("2 Dec 2026"). */
export function relativeTime(ms: number, now: number): string {
	const minutes = Math.floor((now - ms) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
	if (hours < 48) return "yesterday";
	const date = new Date(ms);
	return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** A `<time>` element: the relative time, with the full UTC time as its title. Empty for no time. */
export function timeTag(ms: number | undefined, now: number): string {
	if (ms === undefined) return "";
	return `<time datetime="${new Date(ms).toISOString()}" title="${utcTime(ms)}">${relativeTime(ms, now)}</time>`;
}

/** The name of a month (UTC, `YYYY-MM`): "November 2026". */
export function monthName(month: string): string {
	const [year = "", number = "1"] = month.split("-");
	return `${MONTH_NAMES[Number(number) - 1] ?? ""} ${year}`;
}

/** The month `months` before (negative) or after `month` (UTC, `YYYY-MM`). */
export function shiftMonth(month: string, months: number): string {
	const date = new Date(`${month}-01T00:00:00Z`);
	date.setUTCMonth(date.getUTCMonth() + months);
	return monthOf(date);
}

/**
 * The month picker of a page by month: the month by name, between links to the earlier and the later month (the `month`
 * parameter). Each link shows its month by name ("October 2026"), or by its short name ("Oct") on a phone. The current
 * month (UTC) of `now`, or a later month, has no link to the later month, because that month has not started.
 */
export function monthLinks(path: string, month: string, now: number): string {
	const step = (to: string, rel: "prev" | "next") => {
		const name = monthName(to);
		const label = rel === "prev" ? "Earlier month" : "Later month";
		const names = `<span class="month-picker-long">${name}</span><span class="month-picker-short">${MONTHS[Number(to.slice(5, 7)) - 1] ?? ""}</span>`;
		const chevron = icon(rel === "prev" ? "chevron-left" : "chevron-right");
		return `<a class="month-picker-step month-picker-${rel}" href="${path}?month=${to}" rel="${rel}" aria-label="${label}: ${name}">${rel === "prev" ? chevron + names : names + chevron}</a>`;
	};
	const later = month < monthOf(new Date(now)) ? step(shiftMonth(month, 1), "next") : "";
	return `<nav class="month-picker" aria-label="Month">${step(shiftMonth(month, -1), "prev")}<span class="month-picker-current" aria-current="date">${monthName(month)}</span>${later}</nav>`;
}

/** The page header of a page by month: the h1 and one sentence (HTML), with the month picker beside them. */
export function monthPageHeader(parts: { title: string; description: string; path: string; month: string; now: number }): string {
	return `<div class="page-header-row"><div class="page-header"><h1 class="page-title">${escapeHtml(parts.title)}</h1><p class="page-description">${parts.description}</p></div>${monthLinks(parts.path, parts.month, parts.now)}</div>`;
}

/** A card: white, with a 1px ring. Each part is HTML; `table` goes edge to edge under the header. */
export function card(parts: {
	title?: string;
	/** The title as a heading of the page; default h2. */
	heading?: "h2" | "h3";
	description?: string;
	/** An action at the top right of the header, such as a link button. */
	action?: string;
	body?: string;
	table?: string;
	footer?: string;
	id?: string;
}): string {
	const tag = parts.heading ?? "h2";
	const header =
		parts.title !== undefined || parts.description !== undefined
			? `<div class="card-header">${parts.title !== undefined ? `<${tag}>${escapeHtml(parts.title)}</${tag}>` : ""}${
					parts.description !== undefined ? `<p class="card-description">${parts.description}</p>` : ""
				}${parts.action ? `<div class="card-action">${parts.action}</div>` : ""}</div>`
			: "";
	const body = parts.body ? `<div class="card-content">${parts.body}</div>` : "";
	const footer = parts.footer ? `<div class="card-footer">${parts.footer}</div>` : "";
	return `<section class="card"${parts.id ? ` id="${escapeHtml(parts.id)}"` : ""}>${header}${body}${parts.table ?? ""}${footer}</section>`;
}

/** A column of a table. `numeric` aligns right; `block` puts a long value under its label on a phone. */
export interface Column {
	readonly label: string;
	readonly numeric?: boolean;
	readonly block?: boolean;
}

/**
 * A table. Each cell is HTML. Under 640px each row becomes a stack: the first cell as its title, then each other cell
 * with its column label. `foot`: rows of totals, with the first cell as a row header.
 */
export function table(columns: readonly Column[], rows: readonly (readonly string[])[], foot: readonly (readonly string[])[] = []): string {
	const cls = (c: Column | undefined) => {
		const names = [c?.numeric ? "numeric" : "", c?.block ? "cell-block" : ""].filter(Boolean).join(" ");
		return names ? ` class="${names}"` : "";
	};
	const label = (c: Column | undefined) => ` data-label="${escapeHtml(c?.label ?? "")}"`;
	const head = columns.map((c) => `<th scope="col"${cls(c)}>${escapeHtml(c.label)}</th>`).join("");
	const line = (cells: readonly string[], header: boolean) =>
		`<tr>${cells
			.map((cell, i) =>
				header && i === 0
					? `<th scope="row"${cls(columns[i])}${label(columns[i])}>${cell}</th>`
					: `<td${cls(columns[i])}${label(columns[i])}>${cell}</td>`,
			)
			.join("")}</tr>`;
	const body = rows.map((cells) => line(cells, false)).join("");
	const tfoot = foot.length > 0 ? `<tfoot>${foot.map((cells) => line(cells, true)).join("")}</tfoot>` : "";
	return `<div class="table-wrap"><table class="table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${tfoot}</table></div>`;
}

/** An empty state: an icon, a title, one sentence and an optional action. `description` and `action` are HTML. */
export function emptyState(parts: { icon?: IconName; title: string; description: string; action?: string }): string {
	return `<div class="empty"><div class="empty-header"><div class="empty-media">${icon(parts.icon ?? "inbox")}</div><p class="empty-title">${escapeHtml(parts.title)}</p><p class="empty-description">${parts.description}</p></div>${
		parts.action ? `<div class="actions">${parts.action}</div>` : ""
	}</div>`;
}

/** One Finding as the Review recorded it. Each field can be missing in an old or damaged record. */
export interface FindingView {
	readonly severity: string;
	readonly where: string;
	readonly body: string;
}

/** The Findings of a Review record as views; none when the record is not a list. */
export function findingViews(findings: Json): FindingView[] {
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

/**
 * The Findings of one Review, grouped by Severity: Important first, then Nit, then Pre-existing, then any other. Each
 * group has a count, and each Finding its file and line and its text. The pull request page and the Run page use it.
 */
export function findingGroups(findings: readonly FindingView[]): string {
	const known: readonly string[] = SEVERITIES;
	const order = [...known, ...new Set(findings.map((f) => f.severity).filter((s) => !known.includes(s)))];
	return `<div class="finding-groups">${order
		.map((severity) => {
			const group = findings.filter((f) => f.severity === severity);
			if (group.length === 0) return "";
			const count = `${group.length}<span class="sr-only"> ${group.length === 1 ? "problem" : "problems"}</span>`;
			const items = group
				.map((f) => `<li class="item"><p class="item-meta mono">${escapeHtml(f.where)}</p><p class="text-block">${escapeHtml(f.body)}</p></li>`)
				.join("");
			return `<section class="finding-group"><h3 class="finding-group-title">${escapeHtml(severityLabel(severity))}<span class="badge badge-secondary">${count}</span></h3><ul class="item-list">${items}</ul></section>`;
		})
		.join("")}</div>`;
}

/** "1 problem", "4 problems". */
export function problemCount(count: number): string {
	return count === 1 ? "1 problem" : `${count} problems`;
}

/** A commit that the Steward pushed, with the comment it posted on the pull request. */
export interface StewardPush {
	/** The Steward Run that pushed it. */
	readonly run: string;
	readonly sha: string;
	readonly comment: string;
}

/** A link to the Run page, as a small button. */
export function viewRunButton(name: string): string {
	return `<a class="${buttonClass("ghost", "sm")}" href="${runHref(name)}">View Run${icon("arrow-right")}</a>`;
}

/**
 * The "Steward fixes" card of the pull request page and the Run page: each commit that the Steward pushed, with its
 * comment. `canStillPush`: the Steward can still push (the pull request page, or a Run that is not over), so the empty
 * state says "No fixes yet". `runLinks`: each fix links to its Run.
 */
export function stewardFixesCard(parts: { repo: string | undefined; pushes: readonly StewardPush[]; canStillPush: boolean; runLinks?: boolean }): string {
	const title = "Steward fixes";
	if (parts.pushes.length === 0) {
		return card({
			title,
			body: parts.canStillPush
				? emptyState({ icon: "git-pull-request", title: "No fixes yet", description: "When the Steward pushes a fix, the fix shows here." })
				: emptyState({ icon: "git-pull-request", title: "No fixes", description: "The Steward pushed no fix." }),
		});
	}
	const count = parts.pushes.length === 1 ? "1 fix" : `${parts.pushes.length} fixes`;
	return card({
		title,
		description: `The Steward pushed ${count}.`,
		body: pushList(parts.repo, parts.pushes, parts.runLinks ? (p) => viewRunButton(p.run) : undefined),
	});
}

/**
 * The Steward pushes as a list: each short commit (a link to the commit on GitHub when the Repo is known), its comment
 * and, with `action`, a control beside the commit.
 */
function pushList(repo: string | undefined, pushes: readonly StewardPush[], action?: (push: StewardPush) => string): string {
	const items = pushes
		.map((p) => {
			const sha = `<code>${escapeHtml(p.sha.slice(0, 12))}</code>`;
			const commit =
				repo === undefined
					? `<span class="mono">${sha}</span>`
					: `<a class="prose-link mono" href="${escapeHtml(githubCommitUrl(repo, p.sha))}" target="_blank" rel="noopener noreferrer">${sha}<span class="sr-only"> (opens GitHub in a new tab)</span></a>`;
			return `<li class="item"><div class="item-header">${commit}${action ? action(p) : ""}</div><p class="text-block">${escapeHtml(p.comment)}</p></li>`;
		})
		.join("");
	return `<ul class="item-list">${items}</ul>`;
}

/** An alert: a callout with a title and a description (HTML). `destructive` is for an error. */
export function alert(parts: { title: string; description: string; tone?: "default" | "destructive"; icon?: IconName }): string {
	const tone = parts.tone ?? "default";
	return `<div class="alert${tone === "destructive" ? " alert-destructive" : ""}" role="${tone === "destructive" ? "alert" : "note"}">${icon(parts.icon ?? (tone === "destructive" ? "circle-alert" : "triangle-alert"))}<p class="alert-title">${escapeHtml(parts.title)}</p><div class="alert-description">${parts.description}</div></div>`;
}

/** A field: a label over a control, with an optional description. The control must carry the same `id`. */
export function field(parts: { id: string; label: string; control: string; description?: string }): string {
	return `<div class="field"><label class="field-label" for="${escapeHtml(parts.id)}">${escapeHtml(parts.label)}</label>${parts.control}${
		parts.description ? `<p class="field-description">${parts.description}</p>` : ""
	}</div>`;
}

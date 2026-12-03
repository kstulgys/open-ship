// Server-rendered HTML of the dashboard. Every value from a Run, the Forge or a model is escaped. The live Run view is a
// small inline script that opens the WebSocket and draws each view with textContent.
import type { Json, RunSummary } from "../durable/durable.ts";
import type { PersonalFallback } from "../instance-config/instance-config.ts";
import { payerLine } from "../models/models.ts";
import type { FlowView } from "./connect-flows.ts";
import { SEVERITIES, SEVERITY_LABELS, type Severity } from "../review/findings.ts";
import { escapeHtml } from "../shared/html.ts";
import { monthOf, type SpendTotal } from "../spend/spend.ts";
import type { SetupScriptRun } from "../steward/setup-record.ts";

export interface PageUser {
	readonly login: string;
	/** The Instance has Personal sign-ins on: the header links to "My sign-in". */
	readonly mySignIn?: boolean;
	/** Show "Sign out": false when a trusted proxy signs people in, because the dashboard cannot sign them out. */
	readonly signOut?: boolean;
}

type RunRow = RunSummary & { spend: SpendTotal };

const STYLE = `body{font:14px/1.5 system-ui,sans-serif;margin:0;color:#1f2328;background:#fff}
header{display:flex;gap:16px;align-items:center;padding:10px 24px;border-bottom:1px solid #d0d7de}
header b{margin-right:auto}main{padding:16px 24px;max-width:1200px}
table{border-collapse:collapse;width:100%;margin:8px 0 20px}th,td{text-align:left;padding:4px 8px;border-bottom:1px solid #eaeef2;vertical-align:top}
th{font-weight:600;background:#f6f8fa}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
pre{white-space:pre-wrap;word-break:break-word;background:#f6f8fa;padding:8px;border-radius:6px;margin:4px 0}
.status{font-weight:600}.agent{border:1px solid #d0d7de;border-radius:6px;padding:8px 12px;margin:12px 0}
.role{color:#59636e;font-size:12px}.streaming{border-left:3px solid #0969da}.muted{color:#59636e}`;

export function simplePage(title: string, body: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)} · Open Ship</title><style>${STYLE}</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

export function layout(user: PageUser, title: string, body: string, script = ""): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)} · Open Ship</title><style>${STYLE}</style></head>
<body><header><b>Open Ship</b><a href="/">Runs</a><a href="/spend">Spend</a><a href="/review">Review</a>${user.mySignIn ? '<a href="/me/sign-in">My sign-in</a>' : ""}<span class="muted">Signed in as ${escapeHtml(user.login)}</span>${user.signOut === false ? "" : '<a href="/auth/logout">Sign out</a>'}</header>
<main><h1>${escapeHtml(title)}</h1>${body}</main>${script}</body></html>`;
}

const AGENT_NAMES: Readonly<Record<string, string>> = {
	"openship.review": "Review",
	"openship.steward": "Steward",
	"openship.repo-config-check": "Repo config check",
	"openship.approvals": "Approvals",
	"openship.classifier": "Classifier",
};

function agentName(run: RunSummary): string {
	return AGENT_NAMES[run.workflow] ?? run.workflow;
}

export function usd(total: SpendTotal): string {
	if (total.cost === null) return total.totalTokens > 0 ? "tokens only" : "$0.00";
	return dollars(total.cost);
}

function dollars(cost: number): string {
	return cost > 0 && cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

function time(ms: number | undefined): string {
	return ms === undefined ? "" : new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

function runLink(run: RunSummary): string {
	return `<a href="/run?name=${encodeURIComponent(run.name)}">${escapeHtml(run.name)}</a>`;
}

function pullHref(repo: string, number: number): string {
	return `/pulls/${repo.split("/").map(encodeURIComponent).join("/")}/${number}`;
}

function runTable(runs: readonly RunRow[], withPull: boolean): string {
	if (runs.length === 0) return `<p class="muted">No Runs yet.</p>`;
	const rows = runs
		.map(
			(r) => `<tr>${
				withPull
					? `<td>${escapeHtml(r.repo ?? "")}</td><td>${r.repo && r.pullRequest !== undefined ? `<a href="${pullHref(r.repo, r.pullRequest)}">#${r.pullRequest}</a>` : ""}</td>`
					: ""
			}<td>${escapeHtml(agentName(r))}</td><td>${runLink(r)}</td><td class="status">${escapeHtml(r.status)}</td><td>${time(r.startedAt)}</td><td class="n">${usd(r.spend)}</td><td class="n">${r.spend.totalTokens}</td></tr>`,
		)
		.join("");
	return `<table><thead><tr>${withPull ? "<th>Repo</th><th>Pull request</th>" : ""}<th>Agent</th><th>Run</th><th>Status</th><th>Started (UTC)</th><th class="n">Spend</th><th class="n">Tokens</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** `next`: the path of the next page of older Runs, or `null` on the last page. */
export function renderRuns(user: PageUser, runs: readonly RunRow[], next: string | null = null): string {
	const byRepo = new Map<string, RunRow[]>();
	for (const run of runs) {
		const repo = run.repo ?? "";
		byRepo.set(repo, [...(byRepo.get(repo) ?? []), run]);
	}
	const sections = [...byRepo]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([repo, list]) => `<h2>${escapeHtml(repo)}</h2>${runTable(list, true)}`)
		.join("");
	const more = next === null ? "" : `<p><a href="${escapeHtml(next)}">Older Runs</a></p>`;
	return layout(user, "Runs", (sections || `<p class="muted">No Runs on the Repos you can read.</p>`) + more);
}

function findingsHtml(findings: Json): string {
	if (!Array.isArray(findings)) return `<p class="muted">No Findings recorded for this Run.</p>`;
	if (findings.length === 0) return "<p>No Findings.</p>";
	const rows = findings
		.map((f) => {
			const finding = (f ?? {}) as Record<string, Json>;
			return `<tr><td>${escapeHtml(String(finding.severity ?? ""))}</td><td>${escapeHtml(`${finding.path ?? ""}:${finding.line ?? ""}`)}</td><td><pre>${escapeHtml(String(finding.body ?? ""))}</pre></td></tr>`;
		})
		.join("");
	return `<table><thead><tr><th>Severity</th><th>Where</th><th>Finding</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function pushesHtml(pushes: readonly { run: string; sha: string; comment: string }[]): string {
	if (pushes.length === 0) return `<p class="muted">No Steward pushes.</p>`;
	return pushes
		.map((p) => `<div class="agent"><div><code>${escapeHtml(p.sha.slice(0, 12))}</code> <span class="muted">${escapeHtml(p.run)}</span></div><pre>${escapeHtml(p.comment)}</pre></div>`)
		.join("");
}

export function renderPull(
	user: PageUser,
	data: {
		repo: string;
		pullRequest: number;
		runs: readonly RunRow[];
		findings: readonly { run: string; findings: Json }[];
		pushes: readonly { run: string; sha: string; comment: string }[];
		spend: SpendTotal;
	},
): string {
	const findings = data.findings.map((f) => `<h3>${escapeHtml(f.run)}</h3>${findingsHtml(f.findings)}`).join("");
	return layout(
		user,
		`${data.repo}#${data.pullRequest}`,
		`<p>Spend on this pull request: <b>${usd(data.spend)}</b> (${data.spend.totalTokens} tokens)</p>
<h2>Runs</h2>${runTable(data.runs, false)}<h2>Findings</h2>${findings || `<p class="muted">No Review has recorded Findings.</p>`}<h2>Steward pushes</h2>${pushesHtml(data.pushes)}`,
	);
}

/** The "Setup scripts" section of a Steward Run page; empty when no round had a setup script. */
function setupScriptsHtml(setups: readonly SetupScriptRun[]): string {
	if (setups.length === 0) return "";
	const rows = setups
		.map(
			(s) =>
				`<tr><td>${s.round}</td><td>${s.exitCode}</td><td>${(s.durationMs / 1000).toFixed(1)} s</td><td><pre>${escapeHtml(s.output)}</pre></td></tr>`,
		)
		.join("");
	return `<h2>Setup scripts</h2><table><thead><tr><th>Round</th><th>Exit code</th><th>Duration</th><th>Output (end)</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export function renderRun(
	user: PageUser,
	data: {
		run: RunRow;
		findings: Json;
		pushes: readonly { run: string; sha: string; comment: string }[];
		setupScripts: readonly SetupScriptRun[];
	},
): string {
	const { run } = data;
	const pull = run.repo && run.pullRequest !== undefined ? ` · <a href="${pullHref(run.repo, run.pullRequest)}">${escapeHtml(run.repo)}#${run.pullRequest}</a>` : "";
	const body = `<p>${escapeHtml(agentName(run))}${pull} · Status <span class="status" id="status">${escapeHtml(run.status)}</span> · Spend ${usd(run.spend)} (${run.spend.totalTokens} tokens)${run.paidBy ? ` · <span id="payer">${escapeHtml(payerLine(run.paidBy))}</span>` : ""}</p>
${run.workflow === "openship.review" ? `<h2>Findings</h2>${findingsHtml(data.findings)}` : ""}
${run.workflow === "openship.steward" ? `<h2>Steward pushes</h2>${pushesHtml(data.pushes)}${setupScriptsHtml(data.setupScripts)}` : ""}
<h2>Live view</h2><p class="muted" id="connection">Connecting…</p><div id="agents"></div>`;
	// JSON.stringify escapes quotes; replacing "<" keeps a run name from closing the script element.
	const name = JSON.stringify(run.name).replaceAll("<", "\\u003c");
	const script = `<script>
(function () {
	var name = ${name};
	var statusEl = document.getElementById("status");
	var connection = document.getElementById("connection");
	var agentsEl = document.getElementById("agents");
	function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
	function render(view) {
		statusEl.textContent = view.run.status;
		agentsEl.replaceChildren();
		view.agents.forEach(function (a) {
			var box = el("div", "agent");
			box.appendChild(el("div", "role", (a.key || ("conversation " + a.id)) + (a.model ? " · " + a.model : "") + (a.busy ? " · working" : "") + (a.failure ? " · " + a.failure : "")));
			a.messages.forEach(function (m) {
				box.appendChild(el("div", "role", m.role + (m.tools ? " · " + m.tools.join(", ") : "")));
				box.appendChild(el("pre", "", m.text));
			});
			if (a.streaming) { box.appendChild(el("div", "role", "streaming")); box.appendChild(el("pre", "streaming", a.streaming)); }
			a.tools.forEach(function (t) { box.appendChild(el("div", "role", "tool " + t.name + " · " + t.status)); if (t.output) box.appendChild(el("pre", "", t.output)); });
			agentsEl.appendChild(box);
		});
	}
	function connect() {
		var socket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/live?name=" + encodeURIComponent(name));
		socket.onopen = function () { connection.textContent = "Live"; };
		socket.onmessage = function (event) { render(JSON.parse(event.data)); };
		socket.onclose = function () { connection.textContent = "Disconnected. Connecting again…"; setTimeout(connect, 2000); };
	}
	connect();
})();
</script>`;
	return layout(user, run.name, body, script);
}

/** Spend by Agent, in all the Repos and in each one. */
interface SpendBreakdown {
	total: SpendTotal;
	agents: Record<string, SpendTotal>;
	repos: readonly { repo: string; total: SpendTotal; agents: Record<string, SpendTotal> }[];
}

export function renderSpend(
	user: PageUser,
	data: SpendBreakdown & {
		month: string;
		/** The tokens that the Member's own Personal sign-in paid for; only when Personal sign-ins are on. */
		mine?: SpendBreakdown;
	},
): string {
	const agents = Object.keys(data.agents);
	const cell = (t: SpendTotal) => `<td class="n">${usd(t)}</td><td class="n">${t.totalTokens}</td>`;
	const head = `<tr><th></th>${agents.map((a) => `<th class="n">${escapeHtml(a)}</th><th class="n">tokens</th>`).join("")}<th class="n">Total</th><th class="n">tokens</th></tr>`;
	const rows = data.repos
		.map((r) => `<tr><td>${escapeHtml(r.repo)}</td>${agents.map((a) => cell(r.agents[a]!)).join("")}${cell(r.total)}</tr>`)
		.join("");
	const all = `<tr><th>Repos you can read</th>${agents.map((a) => cell(data.agents[a]!)).join("")}${cell(data.total)}</tr>`;
	return layout(
		user,
		`Spend ${data.month}`,
		`${monthLinks("/spend", data.month)}
<p>Total of the Repos you can read for ${escapeHtml(data.month)} (UTC): <b id="total">${usd(data.total)}</b>, ${data.total.totalTokens} tokens. Calls on a Subscription sign-in count tokens only.</p>
<table><thead>${head}</thead><tbody>${rows}${all}</tbody></table>${data.mine ? mySpend(data.month, data.mine) : ""}`,
	);
}

/** The month selector of a page by month: links to the earlier and the later month. */
function monthLinks(path: string, month: string): string {
	const shift = (months: number) => {
		const d = new Date(`${month}-01T00:00:00Z`);
		d.setUTCMonth(d.getUTCMonth() + months);
		return monthOf(d);
	};
	return `<p><a href="${path}?month=${shift(-1)}">Earlier month</a> · <a href="${path}?month=${shift(1)}">Later month</a></p>`;
}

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

export function renderReview(user: PageUser, data: { month: string; repos: readonly ReviewStats[] }): string {
	const head = `<tr><th>Repo</th><th class="n">Reviews</th>${SEVERITIES.map((s) => `<th class="n">${escapeHtml(SEVERITY_LABELS[s])}</th>`).join("")}<th class="n">Resolved by a later Review</th><th class="n">Average cost of one Review</th></tr>`;
	const rows = data.repos
		.map(
			(r) =>
				`<tr><td>${escapeHtml(r.repo)}</td><td class="n">${r.reviews}</td>${SEVERITIES.map((s) => `<td class="n">${r.findings[s]}</td>`).join("")}<td class="n">${r.resolved}</td><td class="n">${r.averageCost === null ? '<span class="muted">no cost</span>' : dollars(r.averageCost)}</td></tr>`,
		)
		.join("");
	const table = data.repos.length === 0 ? `<p class="muted">You cannot read a connected Repo.</p>` : `<table><thead>${head}</thead><tbody>${rows}</tbody></table>`;
	return layout(
		user,
		`Review ${data.month}`,
		`${monthLinks("/review", data.month)}
<p>The Reviews that started in ${escapeHtml(data.month)} (UTC), in the Repos you can read. "Resolved by a later Review" counts the Finding threads of earlier Reviews that these Reviews resolved. The average cost counts only the Reviews with a cost: a reused Review and a Review that a Personal or Subscription sign-in paid for in full have none.</p>
${table}`,
	);
}

/** The "My Spend" part of the Spend page: tokens only, because the Member's plan pays for them, not the Instance. */
function mySpend(month: string, mine: SpendBreakdown): string {
	const agents = Object.keys(mine.agents);
	const cell = (t: SpendTotal) => `<td class="n">${t.totalTokens}</td>`;
	const head = `<tr><th></th>${agents.map((a) => `<th class="n">${escapeHtml(a)} tokens</th>`).join("")}<th class="n">Total tokens</th></tr>`;
	const rows = mine.repos
		.map((r) => `<tr><td>${escapeHtml(r.repo)}</td>${agents.map((a) => cell(r.agents[a]!)).join("")}${cell(r.total)}</tr>`)
		.join("");
	const all = `<tr><th>Repos you can read</th>${agents.map((a) => cell(mine.agents[a]!)).join("")}${cell(mine.total)}</tr>`;
	return `<h2>My Spend</h2>
<p>Tokens that your Personal sign-in paid for in ${escapeHtml(month)} (UTC): <b id="my-total">${mine.total.totalTokens}</b>. Your plan pays for them, so they do not count toward the Spend limits.</p>
<table><thead>${head}</thead><tbody>${rows}${all}</tbody></table>`;
}

/** The "My sign-in" page of the signed-in Member. The fallback tells what pays when the Member has no working Personal sign-in. */
export type MySignInData = PersonalFallback & {
	readonly csrf: string;
	readonly providers: readonly { readonly id: string; readonly name: string }[];
	/** `connectedAt` as an ISO time. */
	readonly signIn: { readonly provider: string; readonly connectedAt: string; readonly state: string } | null;
	readonly flow: FlowView | null;
};

/**
 * What happens to the Runs that the Member causes while the Member has no working Personal sign-in, as a sentence part
 * that starts in lower case. `youPay`: the Member is the Fallback Payer. `waits`: the Runs do not start until the
 * Member connects a sign-in.
 */
function withoutSignIn(data: PersonalFallback, youPay: boolean): { readonly text: string; readonly waits: boolean } {
	if (youPay) return { text: "the Runs that you cause, and each Run that no other Personal sign-in pays for, do not start", waits: true };
	if (data.fallback === "payer") return { text: `the Fallback Payer @${escapeHtml(data.fallbackPayer)} pays for the Runs that you cause`, waits: false };
	if (data.fallback === "none") return { text: "Runs that you cause do not start", waits: true };
	return { text: "Runs that you cause use the Instance Credential", waits: false };
}

export function renderMySignIn(user: PageUser, data: MySignInData): string {
	const csrf = `<input type="hidden" name="csrf" value="${escapeHtml(data.csrf)}">`;
	const intro = `<p>Connect your own model subscription here. Your subscription then pays for the Runs that you cause: the Reviews that you ask for with a Command, the Steward sessions that you start and the automatic Runs on the pull requests that you open.</p>
<p>Read the terms of your provider before you connect. When an automated service uses a consumer subscription, this can break the terms of your provider, also when the subscription pays only for your own work.</p>
<p>Open Ship keeps your sign-in encrypted on the data volume of this Instance. The Operator of this Instance can decrypt your sign-in.</p>`;
	const youPay = data.fallback === "payer" && data.fallbackPayer === user.login.toLowerCase();
	const fallbackPayer = youPay
		? "<p>You are the Fallback Payer of this Instance: your Personal sign-in pays for each Run that no other Personal sign-in pays for.</p>"
		: "";
	const until = withoutSignIn(data, youPay);
	const noSignIn = `You have no Personal sign-in. ${until.text[0]!.toUpperCase()}${until.text.slice(1)}${until.waits ? " until you connect one" : ""}.`;
	const reconnect =
		data.signIn?.state === "needs-reconnect"
			? `<p>The provider rejected this sign-in. Connect your subscription again below. Until then, ${until.text}.</p>`
			: "";
	const current = fallbackPayer + (data.signIn
		? `<table><tr><th>Provider</th><th>Connected</th><th>State</th></tr><tr><td>${escapeHtml(data.signIn.provider)}</td><td>${escapeHtml(data.signIn.connectedAt.replace("T", " ").slice(0, 19))} UTC</td><td>${escapeHtml(data.signIn.state.replace("-", " "))}</td></tr></table>${reconnect}`
		: `<p>${noSignIn}</p>`);
	const afterDisconnect = youPay
		? "You are the Fallback Payer, so after this the Runs that no other Personal sign-in pays for do not start."
		: "The Runs that start after this use the fallback.";
	const disconnect = data.signIn
		? `<form method="post" action="/me/sign-in/disconnect">${csrf}<button>Disconnect</button> <span class="muted">Open Ship deletes your sign-in. ${afterDisconnect}</span></form>`
		: "";
	const flow = data.flow;
	let flowHtml = "";
	if (flow) {
		const parts = [`<h2>Sign-in to ${escapeHtml(flow.provider)}</h2>`];
		if (flow.status === "failed") parts.push(`<p>The sign-in failed: ${escapeHtml(flow.error ?? "")}</p>`);
		else {
			if (flow.authUrl) {
				parts.push(`<p><a href="${escapeHtml(flow.authUrl)}" target="_blank" rel="noopener noreferrer">Open the sign-in page of the provider</a></p>`);
			}
			if (flow.instructions) parts.push(`<p>${escapeHtml(flow.instructions)}</p>`);
			if (flow.deviceCode) {
				const { userCode, verificationUri } = flow.deviceCode;
				parts.push(
					`<p>Open <a href="${escapeHtml(verificationUri)}" target="_blank" rel="noopener noreferrer">${escapeHtml(verificationUri)}</a> and enter this code:</p><p><code>${escapeHtml(userCode)}</code></p>`,
				);
			}
			if (flow.progress) parts.push(`<p class="muted">${escapeHtml(flow.progress)}</p>`);
			if (flow.status === "prompt" && flow.prompt) {
				parts.push(`<form method="post" action="/me/sign-in/answer">${csrf}<label>${escapeHtml(flow.prompt.message)} <input name="code" autocomplete="off" required${flow.prompt.placeholder ? ` placeholder="${escapeHtml(flow.prompt.placeholder)}"` : ""}></label> <button>Send</button></form>`);
			} else {
				// The flow waits for the provider: read the page again soon.
				parts.push(`<p class="muted">Waiting for the provider. This page reloads.</p><meta http-equiv="refresh" content="3">`);
			}
		}
		const end = flow.status === "failed" ? "Close" : "Cancel the sign-in";
		parts.push(`<form method="post" action="/me/sign-in/cancel">${csrf}<button>${end}</button></form>`);
		flowHtml = parts.join("");
	}
	const connect = data.providers
		.map(
			(p) =>
				`<form method="post" action="/me/sign-in/connect">${csrf}<input type="hidden" name="provider" value="${escapeHtml(p.id)}"><button>Connect ${escapeHtml(p.name)}</button> <span class="muted">${escapeHtml(p.id)}</span></form>`,
		)
		.join("");
	const body = `${intro}<h2>Your sign-in</h2>${current}${disconnect}${flowHtml}<h2>Connect a subscription</h2><p>A new connection replaces your earlier one.</p>${connect}`;
	return layout(user, "My sign-in", body);
}

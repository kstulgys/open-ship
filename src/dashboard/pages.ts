// Server-rendered HTML of the dashboard. Every value from a Run, the Forge or a model is escaped. The live Run view is a
// small inline script that opens the WebSocket and draws each view with textContent.
import type { Json, RunSummary } from "../durable/durable.ts";
import type { SpendTotal } from "../spend/spend.ts";

export interface PageUser {
	readonly login: string;
}

type RunRow = RunSummary & { spend: SpendTotal };

export function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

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
<body><header><b>Open Ship</b><a href="/">Runs</a><a href="/spend">Spend</a><span class="muted">Signed in as ${escapeHtml(user.login)}</span><a href="/auth/logout">Sign out</a></header>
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
	return total.cost > 0 && total.cost < 0.01 ? `$${total.cost.toFixed(4)}` : `$${total.cost.toFixed(2)}`;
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

export function renderRuns(user: PageUser, runs: readonly RunRow[]): string {
	const byRepo = new Map<string, RunRow[]>();
	for (const run of runs) {
		const repo = run.repo ?? "";
		byRepo.set(repo, [...(byRepo.get(repo) ?? []), run]);
	}
	const sections = [...byRepo]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([repo, list]) => `<h2>${escapeHtml(repo)}</h2>${runTable(list, true)}`)
		.join("");
	return layout(user, "Runs", sections || `<p class="muted">No Runs on the Repos you can read.</p>`);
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

export function renderRun(user: PageUser, data: { run: RunRow; findings: Json; pushes: readonly { run: string; sha: string; comment: string }[] }): string {
	const { run } = data;
	const pull = run.repo && run.pullRequest !== undefined ? ` · <a href="${pullHref(run.repo, run.pullRequest)}">${escapeHtml(run.repo)}#${run.pullRequest}</a>` : "";
	const body = `<p>${escapeHtml(agentName(run))}${pull} · Status <span class="status" id="status">${escapeHtml(run.status)}</span> · Spend ${usd(run.spend)} (${run.spend.totalTokens} tokens)</p>
${run.workflow === "openship.review" ? `<h2>Findings</h2>${findingsHtml(data.findings)}` : ""}
${run.workflow === "openship.steward" ? `<h2>Steward pushes</h2>${pushesHtml(data.pushes)}` : ""}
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

export function renderSpend(
	user: PageUser,
	data: {
		month: string;
		total: SpendTotal;
		agents: Record<string, SpendTotal>;
		repos: readonly { repo: string; total: SpendTotal; agents: Record<string, SpendTotal> }[];
	},
): string {
	const start = new Date(`${data.month}-01T00:00:00Z`);
	const shift = (months: number) => {
		const d = new Date(start);
		d.setUTCMonth(d.getUTCMonth() + months);
		return d.toISOString().slice(0, 7);
	};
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
		`<p><a href="/spend?month=${shift(-1)}">Earlier month</a> · <a href="/spend?month=${shift(1)}">Later month</a></p>
<p>Total of the Repos you can read for ${escapeHtml(data.month)} (UTC): <b id="total">${usd(data.total)}</b>, ${data.total.totalTokens} tokens. Calls on a Subscription sign-in count tokens only.</p>
<table><thead>${head}</thead><tbody>${rows}${all}</tbody></table>`,
	);
}

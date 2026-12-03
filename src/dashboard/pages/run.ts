// The page of one Run (`/run?name=...`). It opens with one sentence: which Agent ran, on which pull request, with
// which status and AI spend, and who paid. The Run name is secondary text under it. Then the Findings of a Review, or
// the pushes and the setup scripts of a Steward session, then the live view ("Live activity"). The live view is a small
// inline script that opens the WebSocket, draws one card for each conversation with textContent only, folds the tool
// output in <details>, and connects again after a close.
import type { Json } from "../../durable/durable.ts";
import type { RunStatus } from "../../durable/runs.ts";
import type { PaidBy } from "../../models/models.ts";
import { SEVERITIES, SEVERITY_LABELS, type Severity } from "../../review/findings.ts";
import type { SetupScriptRun } from "../../steward/setup-record.ts";
import { layout, type PageContext } from "./layout.ts";
import { agentName, badge, card, escapeHtml, pullHref, type RunRow, statusBadge, statusLook, table, usd } from "./parts.ts";

/** A Run that still works: its spend can still grow, and its records are not all written. */
function isActive(run: RunRow): boolean {
	return run.status === "running" || run.status === "waiting";
}

/** What the Run worked on: the pull request (a link to its page), else the Repo, else nothing. */
function subjectHtml(run: RunRow): string {
	if (run.repo !== undefined && run.pullRequest !== undefined) {
		return ` of <a class="prose-link" href="${pullHref(run.repo, run.pullRequest)}">${escapeHtml(run.repo)}#${run.pullRequest}</a>`;
	}
	return run.repo !== undefined ? ` of ${escapeHtml(run.repo)}` : "";
}

/** The AI spend part of the summary sentence; empty for a Run that made no model calls. */
function spendClause(run: RunRow): string {
	if (run.paidBy === undefined && run.spend.totalTokens === 0) return "";
	const soFar = isActive(run) ? " so far" : "";
	if (run.spend.cost === null && run.spend.totalTokens > 0) return isActive(run) ? " and a subscription pays its AI spend" : " and a subscription paid its AI spend";
	return ` and its AI spend${soFar} is ${usd(run.spend)}`;
}

/** Who paid for the model calls of the Run, in the page words of the payer line. */
export function payerSentence(paidBy: PaidBy): string {
	if (paidBy.type === "instance") return "Paid by the AI account of this Open Ship.";
	if (paidBy.type === "personal") {
		return `Paid by the ${paidBy.provider} subscription of @${paidBy.login}${paidBy.fallbackPayer ? ", the backup subscription" : ""}.`;
	}
	const backup = paidBy.fallbackPayer ? ", the backup subscription," : "";
	if (paidBy.role === undefined) {
		return paidBy.payer === undefined ? "Not paid: no AI subscription works." : `Not paid: the AI subscription of @${paidBy.payer}${backup} does not work.`;
	}
	return `Not paid: the AI subscription of @${paidBy.payer ?? "?"}${backup} has no model for the ${paidBy.role} role.`;
}

function headerHtml(run: RunRow): string {
	const sentence = `The ${escapeHtml(agentName(run))}${subjectHtml(run)} is <span id="status">${statusBadge(run.status)}</span>${spendClause(run)}.`;
	const payer = run.paidBy ? `<p class="page-description" id="payer">${escapeHtml(payerSentence(run.paidBy))}</p>` : "";
	return `<div class="page-header run-header"><h1 class="page-title run-summary">${sentence}</h1>${payer}<p class="run-name"><span class="sr-only">Run name: </span><span class="mono">${escapeHtml(run.name)}</span></p></div>`;
}

function severityBadge(severity: string): string {
	const label = SEVERITY_LABELS[severity as Severity] ?? severity;
	return badge(label, severity === "important" ? "destructive" : severity === "nit" ? "secondary" : "outline");
}

/** The "Problems found" card of a Review Run: one row for each Finding, the most severe first. */
function findingsCard(run: RunRow, findings: Json): string {
	const title = "Problems found";
	if (!Array.isArray(findings)) {
		const text = isActive(run) ? "The Review has not finished. Its problems show here when it ends." : "This Review recorded no problems.";
		return card({ title, body: `<p class="muted">${text}</p>` });
	}
	if (findings.length === 0) return card({ title, body: `<p class="muted">The Review found no problems.</p>` });
	const rank = (f: Record<string, Json>) => {
		const i = SEVERITIES.indexOf(f.severity as Severity);
		return i === -1 ? SEVERITIES.length : i;
	};
	const rows = findings
		.map((f) => (f ?? {}) as Record<string, Json>)
		.sort((a, b) => rank(a) - rank(b))
		.map((finding) => [
			severityBadge(String(finding.severity ?? "")),
			`<span class="mono">${escapeHtml(`${finding.path ?? ""}:${finding.line ?? ""}`)}</span>`,
			`<p class="text-block">${escapeHtml(String(finding.body ?? ""))}</p>`,
		]);
	return card({
		title,
		description: findings.length === 1 ? "1 problem" : `${findings.length} problems`,
		table: table([{ label: "Severity" }, { label: "File and line" }, { label: "Problem", block: true }], rows),
	});
}

/** The commit on GitHub. */
function githubCommitUrl(repo: string, sha: string): string {
	return `https://github.com/${repo.split("/").map(encodeURIComponent).join("/")}/commit/${encodeURIComponent(sha)}`;
}

/** The "Steward pushes" card: each commit that the Steward pushed, with the comment it posted. */
function pushesCard(run: RunRow, pushes: readonly { run: string; sha: string; comment: string }[]): string {
	if (pushes.length === 0) {
		return card({ title: "Steward pushes", body: `<p class="muted">${isActive(run) ? "The Steward has pushed no commit yet." : "The Steward pushed no commit."}</p>` });
	}
	const items = pushes
		.map((p) => {
			const sha = escapeHtml(p.sha.slice(0, 12));
			const commit = run.repo
				? `<a class="prose-link mono" href="${escapeHtml(githubCommitUrl(run.repo, p.sha))}" target="_blank" rel="noopener noreferrer">${sha}<span class="sr-only"> (opens in a new tab)</span></a>`
				: `<span class="mono">${sha}</span>`;
			return `<li class="item"><p class="item-title">Commit ${commit}</p><p class="text-block muted">${escapeHtml(p.comment)}</p></li>`;
		})
		.join("");
	return card({ title: "Steward pushes", body: `<ul class="item-list">${items}</ul>` });
}

/** The "Setup scripts" card of a Steward Run page: each round with its exit code, duration and the end of the output. */
function setupScriptsCard(setups: readonly SetupScriptRun[]): string {
	if (setups.length === 0) return "";
	const items = setups
		.map((s) => {
			const exit = badge(`Exit code ${s.exitCode}`, s.exitCode === 0 ? "secondary" : "destructive");
			const output = s.output === "" ? `<p class="muted">No output.</p>` : `<details class="fold"${s.exitCode === 0 ? "" : " open"}><summary>End of the output</summary><pre>${escapeHtml(s.output)}</pre></details>`;
			return `<li class="item"><p class="item-title">Round ${s.round} ${exit} <span class="muted">${(s.durationMs / 1000).toFixed(1)} s</span></p>${output}</li>`;
		})
		.join("");
	return card({ title: "Setup scripts", description: "The setup script of each round runs before the model.", body: `<ol class="item-list">${items}</ol>` });
}

/** The status badge of each status the live view can get, for the script. */
const STATUS_LOOKS = Object.fromEntries(
	(["running", "waiting", "completed", "stopped", "failed"] satisfies RunStatus[]).map((s) => [s, statusLook(s)]),
);

const LIVE_SECTION = `<section class="stack live" aria-labelledby="live-title"><div class="section-header"><h2 class="section-title" id="live-title">Live activity</h2><span id="connection" class="badge badge-outline" role="status">Connecting</span></div><p class="muted">Each conversation of the Agent with the model. Open a tool output to read it.</p><div class="stack" id="agents"><p class="muted">The conversations show here when the page connects.</p></div></section>`;

export function renderRun(
	context: PageContext,
	data: {
		run: RunRow;
		findings: Json;
		pushes: readonly { run: string; sha: string; comment: string }[];
		setupScripts: readonly SetupScriptRun[];
	},
): string {
	const { run } = data;
	const details =
		run.workflow === "openship.review"
			? findingsCard(run, data.findings)
			: run.workflow === "openship.steward"
				? pushesCard(run, data.pushes) + setupScriptsCard(data.setupScripts)
				: "";
	const title = run.repo !== undefined && run.pullRequest !== undefined ? `${agentName(run)} of ${run.repo}#${run.pullRequest}` : agentName(run);
	// JSON.stringify escapes quotes; replacing "<" keeps a value from closing the script element.
	const json = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");
	const script = `<script>
(function () {
	var name = ${json(run.name)};
	var looks = ${json(STATUS_LOOKS)};
	var statusEl = document.getElementById("status");
	var connection = document.getElementById("connection");
	var agentsEl = document.getElementById("agents");
	// The keys of the folds that the person opened, so that a new frame keeps them open.
	var opened = {};
	function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
	function badge(text, variant, dot) { var b = el("span", "badge badge-" + variant); if (dot) b.appendChild(el("span", "badge-dot")); b.appendChild(document.createTextNode(text)); return b; }
	function fold(key, label, text, error) {
		if (!text) { var line = el("p", "message-label", label); if (error) { line.appendChild(document.createTextNode(" ")); line.appendChild(badge("Error", "destructive")); } return line; }
		var d = el("details", "fold");
		var s = el("summary", "", label);
		if (error) { s.appendChild(document.createTextNode(" ")); s.appendChild(badge("Error", "destructive")); }
		d.appendChild(s);
		d.appendChild(el("pre", "code-block", text));
		d.open = opened[key] === true;
		d.addEventListener("toggle", function () { opened[key] = d.open; });
		return d;
	}
	function message(label, text) {
		var m = el("div", "message");
		m.appendChild(el("p", "message-label", label));
		if (text) m.appendChild(el("p", "text-block", text));
		return m;
	}
	function setStatus(status) {
		var look = looks[status] || { word: status, variant: "outline", dot: false };
		statusEl.replaceChildren(badge(look.word, look.variant, look.dot));
	}
	function setConnection(text, variant, dot) {
		connection.className = "badge badge-" + variant;
		connection.replaceChildren();
		if (dot) connection.appendChild(el("span", "badge-dot"));
		connection.appendChild(document.createTextNode(text));
	}
	function render(view) {
		setStatus(view.run.status);
		agentsEl.replaceChildren();
		if (view.agents.length === 0) agentsEl.appendChild(el("p", "muted", "No conversation has started yet."));
		view.agents.forEach(function (a) {
			var box = el("section", "card conversation");
			var header = el("div", "card-header");
			header.appendChild(el("h3", "", a.key || ("Conversation " + a.id)));
			if (a.model) header.appendChild(el("p", "card-description mono", a.model));
			if (a.busy) { var action = el("div", "card-action"); action.appendChild(badge("Working", "outline", true)); header.appendChild(action); }
			box.appendChild(header);
			var content = el("div", "card-content transcript");
			if (a.failure) content.appendChild(el("p", "live-failure", "The model stopped: " + a.failure));
			a.messages.forEach(function (m, i) {
				var key = a.id + ":m" + i;
				if (m.role === "user") content.appendChild(fold(key, "Instructions", m.text));
				else if (m.role === "tool") content.appendChild(fold(key, "Tool output: " + (m.tools || []).join(", "), m.text, m.isError));
				else content.appendChild(message("Model" + (m.tools ? " · calls " + m.tools.join(", ") : ""), m.text));
			});
			if (a.streaming) content.appendChild(message("Model · writing now", a.streaming));
			a.tools.forEach(function (t, i) { content.appendChild(fold(a.id + ":t" + i, "Tool " + t.name + " · " + t.status, t.output)); });
			if (content.childNodes.length === 0) content.appendChild(el("p", "muted", "No messages yet."));
			box.appendChild(content);
			agentsEl.appendChild(box);
		});
	}
	function connect() {
		var socket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/live?name=" + encodeURIComponent(name));
		socket.onopen = function () { setConnection("Live", "secondary", true); };
		socket.onmessage = function (event) { render(JSON.parse(event.data)); };
		socket.onclose = function () { setConnection("Connecting again", "outline", false); setTimeout(connect, 2000); };
	}
	connect();
})();
</script>`;
	return layout(context, { title, nav: "pulls", header: headerHtml(run), body: `${details}${LIVE_SECTION}`, script });
}

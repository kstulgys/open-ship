// The page of one Run (`/run?name=...`): its Agent, status and AI spend, the Findings of a Review, the pushes and setup
// scripts of a Steward session, and the live view. The live view is a small inline script that opens the WebSocket and
// draws each view with textContent.
import type { Json } from "../../durable/durable.ts";
import { payerLine } from "../../models/models.ts";
import type { SetupScriptRun } from "../../steward/setup-record.ts";
import { layout, type PageContext } from "./layout.ts";
import { agentName, card, escapeHtml, pullHref, type RunRow, table, usd } from "./parts.ts";

function findingsHtml(findings: Json): { body?: string; table?: string } {
	if (!Array.isArray(findings)) return { body: `<p class="muted">No Findings recorded for this Run.</p>` };
	if (findings.length === 0) return { body: "<p>No Findings.</p>" };
	return {
		table: table(
			[{ label: "Severity" }, { label: "Where" }, { label: "Finding", block: true }],
			findings.map((f) => {
				const finding = (f ?? {}) as Record<string, Json>;
				return [
					escapeHtml(String(finding.severity ?? "")),
					`<span class="mono">${escapeHtml(`${finding.path ?? ""}:${finding.line ?? ""}`)}</span>`,
					`<pre>${escapeHtml(String(finding.body ?? ""))}</pre>`,
				];
			}),
		),
	};
}

function pushesHtml(pushes: readonly { run: string; sha: string; comment: string }[]): string {
	if (pushes.length === 0) return `<p class="muted">No Steward pushes.</p>`;
	return pushes
		.map((p) => `<div class="stack"><p><code>${escapeHtml(p.sha.slice(0, 12))}</code></p><pre class="code-block">${escapeHtml(p.comment)}</pre></div>`)
		.join("");
}

/** The "Setup scripts" card of a Steward Run page; empty when no round had a setup script. */
function setupScriptsHtml(setups: readonly SetupScriptRun[]): string {
	if (setups.length === 0) return "";
	return card({
		title: "Setup scripts",
		table: table(
			[{ label: "Round" }, { label: "Exit code", numeric: true }, { label: "Duration", numeric: true }, { label: "Output (end)", block: true }],
			setups.map((s) => [String(s.round), String(s.exitCode), `${(s.durationMs / 1000).toFixed(1)} s`, `<pre>${escapeHtml(s.output)}</pre>`]),
		),
	});
}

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
	const pull =
		run.repo && run.pullRequest !== undefined
			? ` · <a class="prose-link" href="${pullHref(run.repo, run.pullRequest)}">${escapeHtml(run.repo)}#${run.pullRequest}</a>`
			: "";
	const summary = `${escapeHtml(agentName(run))}${pull} · Status <strong id="status">${escapeHtml(run.status)}</strong> · AI spend ${usd(run.spend)} (${run.spend.totalTokens} tokens)${
		run.paidBy ? ` · <span id="payer">${escapeHtml(payerLine(run.paidBy))}</span>` : ""
	}`;
	const header = `<div class="page-header"><h1 class="page-title">${escapeHtml(run.name)}</h1><p class="page-description">${summary}</p></div>`;
	const body = `${run.workflow === "openship.review" ? card({ title: "Findings", ...findingsHtml(data.findings) }) : ""}${
		run.workflow === "openship.steward" ? card({ title: "Steward pushes", body: pushesHtml(data.pushes) }) + setupScriptsHtml(data.setupScripts) : ""
	}<section class="stack" aria-labelledby="live-title"><h2 class="section-title" id="live-title">Live view</h2><p class="muted" id="connection">Connecting…</p><div class="stack" id="agents"></div></section>`;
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
				box.appendChild(el("pre", "code-block", m.text));
			});
			if (a.streaming) { box.appendChild(el("div", "role", "streaming")); box.appendChild(el("pre", "code-block", a.streaming)); }
			a.tools.forEach(function (t) { box.appendChild(el("div", "role", "tool " + t.name + " · " + t.status)); if (t.output) box.appendChild(el("pre", "code-block", t.output)); });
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
	return layout(context, { title: run.name, nav: "pulls", header, body, script });
}

// The page of one pull request (`/pulls/<owner>/<repo>/<number>`): its Runs, the Findings of each Review and the
// Steward pushes.
import type { Json } from "../../durable/durable.ts";
import type { SpendTotal } from "../../spend/spend.ts";
import { layout, type PageContext } from "./layout.ts";
import { agentName, card, escapeHtml, runHref, type RunRow, statusBadge, table, timeTag, usd } from "./parts.ts";

/** The Findings of one Review Run as a table; a sentence when the Run recorded none. */
function findingsTable(findings: Json): string {
	if (!Array.isArray(findings)) return `<p class="muted">No Findings recorded for this Run.</p>`;
	if (findings.length === 0) return "<p>No Findings.</p>";
	return table(
		[{ label: "Severity" }, { label: "Where" }, { label: "Finding", block: true }],
		findings.map((f) => {
			const finding = (f ?? {}) as Record<string, Json>;
			return [
				escapeHtml(String(finding.severity ?? "")),
				`<span class="mono">${escapeHtml(`${finding.path ?? ""}:${finding.line ?? ""}`)}</span>`,
				`<pre>${escapeHtml(String(finding.body ?? ""))}</pre>`,
			];
		}),
	);
}

/** The Steward pushes, each with its short commit and its comment. */
function pushesHtml(pushes: readonly { run: string; sha: string; comment: string }[]): string {
	if (pushes.length === 0) return `<p class="muted">No Steward pushes.</p>`;
	return pushes
		.map(
			(p) =>
				`<div class="stack"><p><code>${escapeHtml(p.sha.slice(0, 12))}</code> <span class="muted mono">${escapeHtml(p.run)}</span></p><pre class="code-block">${escapeHtml(p.comment)}</pre></div>`,
		)
		.join("");
}

export function renderPull(
	context: PageContext,
	data: {
		repo: string;
		pullRequest: number;
		runs: readonly RunRow[];
		findings: readonly { run: string; findings: Json }[];
		pushes: readonly { run: string; sha: string; comment: string }[];
		spend: SpendTotal;
	},
): string {
	const runs =
		data.runs.length === 0
			? card({ title: "Runs", body: `<p class="muted">No Runs yet.</p>` })
			: card({
					title: "Runs",
					table: table(
						[{ label: "Agent" }, { label: "Run", block: true }, { label: "Status" }, { label: "Started" }, { label: "AI spend", numeric: true }, { label: "Tokens", numeric: true }],
						data.runs.map((r) => [
							escapeHtml(agentName(r)),
							`<a class="prose-link mono" href="${runHref(r.name)}">${escapeHtml(r.name)}</a>`,
							statusBadge(r.status),
							timeTag(r.startedAt, context.now),
							usd(r.spend),
							String(r.spend.totalTokens),
						]),
					),
				});
	const findings =
		data.findings.length === 0
			? card({ title: "Findings", body: `<p class="muted">No Review has recorded Findings.</p>` })
			: data.findings
					.map((f) =>
						Array.isArray(f.findings) && f.findings.length > 0
							? card({ title: "Findings", description: `<span class="mono">${escapeHtml(f.run)}</span>`, table: findingsTable(f.findings) })
							: card({ title: "Findings", description: `<span class="mono">${escapeHtml(f.run)}</span>`, body: findingsTable(f.findings) }),
					)
					.join("");
	return layout(context, {
		title: `${data.repo}#${data.pullRequest}`,
		nav: "pulls",
		description: `AI spend on this pull request: <strong>${usd(data.spend)}</strong> (${data.spend.totalTokens} tokens)`,
		body: `${runs}${findings}${card({ title: "Steward pushes", body: pushesHtml(data.pushes) })}`,
	});
}

// The home page (`/`): the newest Runs of the Repos that the person can read, by Repo, with a link to older Runs.
import { layout, type PageContext } from "./layout.ts";
import { agentName, card, emptyState, escapeHtml, pullHref, runHref, type RunRow, statusBadge, table, timeTag, usd } from "./parts.ts";

function runTable(context: PageContext, runs: readonly RunRow[]): string {
	return table(
		[
			{ label: "Pull request" },
			{ label: "Agent" },
			{ label: "Run", block: true },
			{ label: "Status" },
			{ label: "Started" },
			{ label: "AI spend", numeric: true },
			{ label: "Tokens", numeric: true },
		],
		runs.map((r) => [
			r.repo && r.pullRequest !== undefined ? `<a class="prose-link" href="${pullHref(r.repo, r.pullRequest)}">#${r.pullRequest}</a>` : "",
			escapeHtml(agentName(r)),
			`<a class="prose-link mono" href="${runHref(r.name)}">${escapeHtml(r.name)}</a>`,
			statusBadge(r.status),
			timeTag(r.startedAt, context.now),
			usd(r.spend),
			String(r.spend.totalTokens),
		]),
	);
}

/** `next`: the path of the next page of older Runs, or `null` on the last page. */
export function renderRuns(context: PageContext, runs: readonly RunRow[], next: string | null = null): string {
	const byRepo = new Map<string, RunRow[]>();
	for (const run of runs) {
		const repo = run.repo ?? "";
		byRepo.set(repo, [...(byRepo.get(repo) ?? []), run]);
	}
	const sections = [...byRepo]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([repo, list]) => card({ title: repo, table: runTable(context, list) }))
		.join("");
	const empty = card({ body: emptyState({ title: "No Runs yet", description: "No Runs on the Repos you can read." }) });
	const more = next === null ? "" : `<p class="pager"><a href="${escapeHtml(next)}">Older Runs</a></p>`;
	return layout(context, { title: "Runs", nav: "pulls", body: (sections || empty) + more });
}

// The page of one Run (`/run?name=...`). It opens with one sentence: which Agent ran, on which pull request, with
// which status and AI spend, and who paid. The Run name is secondary text under it. Then the Findings of a Review, or
// the pushes and the setup scripts of a Steward session, then the live view ("Live activity"). The live view is a small
// script that opens the WebSocket, draws one card for each conversation with textContent only, folds the tool
// output in <details>, and connects again after a close. The script is an asset (assets/live-view.js), so the Content
// Security Policy needs no inline script.
import type { Json } from "../../durable/durable.ts";
import type { RunStatus } from "../../durable/runs.ts";
import type { PaidBy } from "../../models/models.ts";
import type { SetupScriptRun } from "../../steward/setup-record.ts";
import { ASSETS } from "../assets.ts";
import { layout, type PageContext } from "./layout.ts";
import {
	agentName,
	badge,
	card,
	emptyState,
	escapeHtml,
	findingGroups,
	findingViews,
	isRunning,
	problemCount,
	pullHref,
	pushList,
	type RunRow,
	type StewardPush,
	statusBadge,
	statusLook,
	usd,
} from "./parts.ts";

/** A Run that still works: its Spend can still grow, and its records are not all written. */
function isActive(run: RunRow): boolean {
	return isRunning(run.status);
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

/** A provider that a Member can connect: its id and its name, as "My AI subscription" shows it. */
export interface ProviderName {
	readonly id: string;
	readonly name: string;
}

/**
 * Who paid for the model calls of the Run, in the page words of the payer line. A Personal sign-in names its provider as
 * "My AI subscription" does; a provider that the Instance no longer offers shows by its id.
 */
export function payerSentence(paidBy: PaidBy, providers: readonly ProviderName[] = []): string {
	if (paidBy.type === "instance") return "Paid by the AI account of this Open Ship.";
	if (paidBy.type === "personal") {
		const provider = providers.find((p) => p.id === paidBy.provider)?.name ?? paidBy.provider;
		return `Paid by the ${provider} subscription of @${paidBy.login}${paidBy.fallbackPayer ? ", the backup subscription" : ""}.`;
	}
	const backup = paidBy.fallbackPayer ? ", the backup subscription," : "";
	if (paidBy.role === undefined) {
		return paidBy.payer === undefined ? "Not paid: no AI subscription works." : `Not paid: the AI subscription of @${paidBy.payer}${backup} does not work.`;
	}
	if (paidBy.payer === undefined) return `Not paid: no AI subscription has a model for the ${paidBy.role} role.`;
	return `Not paid: the AI subscription of @${paidBy.payer}${backup} has no model for the ${paidBy.role} role.`;
}

function headerHtml(run: RunRow, providers: readonly ProviderName[]): string {
	const sentence = `The ${escapeHtml(agentName(run))}${subjectHtml(run)} is <span id="status">${statusBadge(run.status)}</span>${spendClause(run)}.`;
	const payer = run.paidBy ? `<p class="page-description" id="payer">${escapeHtml(payerSentence(run.paidBy, providers))}</p>` : "";
	return `<div class="page-header run-header"><h1 class="page-title run-summary">${sentence}</h1>${payer}<p class="run-name"><span class="sr-only">Run name: </span><span class="mono">${escapeHtml(run.name)}</span></p></div>`;
}

/** The "Problems found" card of a Review Run: the Findings by Severity, as on the pull request page. */
function findingsCard(run: RunRow, findings: Json): string {
	const title = "Problems found";
	if (!Array.isArray(findings)) {
		return card({
			title,
			body: isActive(run)
				? emptyState({ icon: "search", title: "Review running", description: "The Review has not finished. Its problems show here when it ends." })
				: emptyState({ icon: "search", title: "No problems recorded", description: "This Review recorded no problems." }),
		});
	}
	const views = findingViews(findings);
	if (views.length === 0) return card({ title, body: emptyState({ icon: "check", title: "No problems found", description: "The Review found no problems." }) });
	return card({ title, description: problemCount(views.length), body: findingGroups(views) });
}

/** The "Steward pushes" card: each commit that the Steward pushed, with the comment it posted, as on the pull request page. */
function pushesCard(run: RunRow, pushes: readonly StewardPush[]): string {
	if (pushes.length === 0) {
		return card({
			title: "Steward pushes",
			body: isActive(run)
				? emptyState({ icon: "git-pull-request", title: "No pushes yet", description: "The Steward has pushed no commit yet." })
				: emptyState({ icon: "git-pull-request", title: "No pushes", description: "The Steward pushed no commit." }),
		});
	}
	return card({ title: "Steward pushes", body: pushList(run.repo, pushes) });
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
		pushes: readonly StewardPush[];
		setupScripts: readonly SetupScriptRun[];
	},
	/** The providers of Personal sign-ins, for their names in the payer line; none without Personal sign-ins. */
	providers: readonly ProviderName[] = [],
): string {
	const { run } = data;
	const details =
		run.workflow === "openship.review"
			? findingsCard(run, data.findings)
			: run.workflow === "openship.steward"
				? pushesCard(run, data.pushes) + setupScriptsCard(data.setupScripts)
				: "";
	const title = run.repo !== undefined && run.pullRequest !== undefined ? `${agentName(run)} of ${run.repo}#${run.pullRequest}` : agentName(run);
	// The live view script comes from the asset route; it reads the Run name and the status badges from this data block,
	// which does not run. JSON.stringify escapes quotes; replacing "<" keeps a value from closing the script element.
	const live = JSON.stringify({ name: run.name, looks: STATUS_LOOKS }).replaceAll("<", "\\u003c");
	const script = `<script type="application/json" id="live-view-data">${live}</script><script src="${ASSETS.liveView}"></script>`;
	return layout(context, { title, nav: "pulls", header: headerHtml(run, providers), body: `${details}${LIVE_SECTION}`, script });
}

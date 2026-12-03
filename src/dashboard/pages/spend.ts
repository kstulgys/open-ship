// The AI spend page (`/spend`): the Spend of a month in the Repos that the person can read, as one total and by Repo and
// Agent, and the tokens that the Member's own Personal sign-in paid for. A total with no cost shows as "Paid by
// subscription"; only the Member's own part counts tokens.
import type { SpendTotal } from "../../spend/spend.ts";
import { layout, type PageContext } from "./layout.ts";
import { card, emptyState, escapeHtml, monthName, monthPageHeader, table, usd } from "./parts.ts";

/** Spend by Agent, in all the Repos and in each one. */
export interface SpendBreakdown {
	total: SpendTotal;
	agents: Record<string, SpendTotal>;
	repos: readonly { repo: string; total: SpendTotal; agents: Record<string, SpendTotal> }[];
}

/** The Agents of the Spend ledger, as GitHub names them. */
const AGENT_LABELS: Readonly<Record<string, string>> = { review: "Review", steward: "Steward", approvals: "Approvals" };

/** A token count with thousands separators: "120,000". */
function tokenCount(tokens: number): string {
	return tokens.toLocaleString("en-US");
}

export function renderSpend(
	context: PageContext,
	data: SpendBreakdown & {
		month: string;
		/** The tokens that the Member's own Personal sign-in paid for; only when Personal sign-ins are on. */
		mine?: SpendBreakdown;
	},
): string {
	const month = monthName(data.month);
	const header = monthPageHeader({
		title: "AI spend",
		description: "What Open Ship spent on AI in the Repos you can read.",
		path: "/spend",
		month: data.month,
	});
	const body =
		data.repos.length === 0
			? card({ body: emptyState({ title: "No Repos to show", description: "You cannot read a connected Repo, so there is no AI spend to show." }) })
			: `${instanceSpend(month, data)}${data.mine ? mySpend(month, data.mine) : ""}`;
	return layout(context, { title: `AI spend, ${month}`, nav: "spend", header, body });
}

/** The total of the month as a large number, then the table by Repo with a column for each Agent. */
function instanceSpend(month: string, data: SpendBreakdown): string {
	const agents = Object.keys(data.agents);
	const columns = [{ label: "Repo" }, ...agents.map((a) => ({ label: AGENT_LABELS[a] ?? a, numeric: true })), { label: "Total", numeric: true }];
	const rows = data.repos.map((r) => [escapeHtml(r.repo), ...agents.map((a) => usd(r.agents[a]!)), usd(r.total)]);
	const all = ["All Repos", ...agents.map((a) => usd(data.agents[a]!)), usd(data.total)];
	// Tokens show only where a subscription paid and there is no cost.
	const tokens = data.total.cost === null && data.total.totalTokens > 0 ? `<span class="stat-note">${tokenCount(data.total.totalTokens)} tokens</span>` : "";
	return card({
		title: `Total for ${month}`,
		description: "A month starts and ends in UTC. Where an AI subscription paid for the calls, there is no cost to show.",
		body: `<p class="stat"><span class="stat-value" id="total">${usd(data.total)}</span>${tokens}</p>`,
		table: table(columns, rows, [all]),
	});
}

/** The part that the Member's own subscription paid for: tokens only, because the subscription pays, not the Instance. */
function mySpend(month: string, mine: SpendBreakdown): string {
	const agents = Object.keys(mine.agents);
	const columns = [{ label: "Repo" }, ...agents.map((a) => ({ label: `${AGENT_LABELS[a] ?? a} tokens`, numeric: true })), { label: "Total tokens", numeric: true }];
	const rows = mine.repos
		.filter((r) => r.total.totalTokens > 0)
		.map((r) => [escapeHtml(r.repo), ...agents.map((a) => tokenCount(r.agents[a]!.totalTokens)), tokenCount(r.total.totalTokens)]);
	const all = ["All Repos", ...agents.map((a) => tokenCount(mine.agents[a]!.totalTokens)), tokenCount(mine.total.totalTokens)];
	return card({
		title: "Paid by your AI subscription",
		description: `The tokens that your own AI subscription paid for in ${escapeHtml(month)}, also as the backup subscription. They do not count toward the spend limits.`,
		body: `<p class="stat"><span class="stat-value" id="my-total">${tokenCount(mine.total.totalTokens)}</span><span class="stat-note">tokens</span></p>`,
		...(rows.length > 0 && { table: table(columns, rows, [all]) }),
	});
}

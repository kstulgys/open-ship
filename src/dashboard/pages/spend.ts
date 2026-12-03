// The Spend page (`/spend`): the Spend of a month by Agent and Repo, in the Repos that the person can read, and the
// tokens that the Member's own Personal sign-in paid for.
import type { SpendTotal } from "../../spend/spend.ts";
import { layout, type PageContext } from "./layout.ts";
import { card, escapeHtml, monthLinks, table, usd } from "./parts.ts";

/** Spend by Agent, in all the Repos and in each one. */
export interface SpendBreakdown {
	total: SpendTotal;
	agents: Record<string, SpendTotal>;
	repos: readonly { repo: string; total: SpendTotal; agents: Record<string, SpendTotal> }[];
}

export function renderSpend(
	context: PageContext,
	data: SpendBreakdown & {
		month: string;
		/** The tokens that the Member's own Personal sign-in paid for; only when Personal sign-ins are on. */
		mine?: SpendBreakdown;
	},
): string {
	const agents = Object.keys(data.agents);
	const cells = (t: SpendTotal) => [usd(t), String(t.totalTokens)];
	const columns = [
		{ label: "Repo" },
		...agents.flatMap((a) => [{ label: a, numeric: true }, { label: `${a} tokens`, numeric: true }]),
		{ label: "Total", numeric: true },
		{ label: "Total tokens", numeric: true },
	];
	const rows = data.repos.map((r) => [escapeHtml(r.repo), ...agents.flatMap((a) => cells(r.agents[a]!)), ...cells(r.total)]);
	const all = ["Repos you can read", ...agents.flatMap((a) => cells(data.agents[a]!)), ...cells(data.total)];
	return layout(context, {
		title: `Spend ${data.month}`,
		nav: "spend",
		body: `${monthLinks("/spend", data.month)}
${card({
	title: "AI spend by Repo",
	description: `Total of the Repos you can read for ${escapeHtml(data.month)} (UTC): <strong id="total">${usd(data.total)}</strong>, ${data.total.totalTokens} tokens. Calls on a Subscription sign-in count tokens only.`,
	table: table(columns, rows, [all]),
})}${data.mine ? mySpend(data.month, data.mine) : ""}`,
	});
}

/** The "My Spend" part of the Spend page: tokens only, because the Member's plan pays for them, not the Instance. */
function mySpend(month: string, mine: SpendBreakdown): string {
	const agents = Object.keys(mine.agents);
	const columns = [{ label: "Repo" }, ...agents.map((a) => ({ label: `${a} tokens`, numeric: true })), { label: "Total tokens", numeric: true }];
	const rows = mine.repos.map((r) => [escapeHtml(r.repo), ...agents.map((a) => String(r.agents[a]!.totalTokens)), String(r.total.totalTokens)]);
	const all = ["Repos you can read", ...agents.map((a) => String(mine.agents[a]!.totalTokens)), String(mine.total.totalTokens)];
	return card({
		title: "My Spend",
		description: `Tokens that your Personal sign-in paid for in ${escapeHtml(month)} (UTC): <strong id="my-total">${mine.total.totalTokens}</strong>. Your plan pays for them, so they do not count toward the Spend limits.`,
		table: table(columns, rows, [all]),
	});
}

// The Spend of each model call: the tokens, and the estimated cost in US dollars, against the Run, the Agent, the Repo
// and the calendar month (UTC). A call on a Subscription sign-in records tokens and no cost. The Instance aggregate keeps
// the entries (src/program/instance-aggregate.ts), and the Spend book sums them by Agent, Repo and month
// (src/spend/spend-book.ts). This module holds the Spend limits and the guard that checks them before a step.
import type { Forge, PullRequestRef } from "../forge/forge.ts";
import { postCommentOnce } from "../forge/marked-comment.ts";
import type { ReviewLevel } from "../instance-config/instance-config.ts";

export const SPEND_AGENTS = ["review", "steward", "approvals"] as const;
/** The Agent that a Spend belongs to. */
export type SpendAgent = (typeof SPEND_AGENTS)[number];

export interface SpendTokens {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
}

/** Tokens and the estimated cost. `cost` is `null` when every call was on a Subscription sign-in. */
export interface SpendTotal extends SpendTokens {
	readonly cost: number | null;
}

/** Several Spend totals added up: the tokens of all, and the cost of those that have one (`null` when none has). */
export function sumSpendTotals(totals: readonly SpendTotal[]): SpendTotal {
	const costs = totals.map((t) => t.cost).filter((c): c is number => c !== null);
	const sum = (pick: (t: SpendTotal) => number) => totals.reduce((total, t) => total + pick(t), 0);
	return {
		input: sum((t) => t.input),
		output: sum((t) => t.output),
		cacheRead: sum((t) => t.cacheRead),
		cacheWrite: sum((t) => t.cacheWrite),
		totalTokens: sum((t) => t.totalTokens),
		cost: costs.length === 0 ? null : costs.reduce((a, b) => a + b, 0),
	};
}

/** What a Run spends on: its Agent, its Repo (`owner/name`) and, for most Runs, its pull request. */
export interface SpendAccount {
	readonly agent: SpendAgent;
	readonly repo: string;
	readonly pullRequest?: number;
	/** The base branch of the pull request, where the Repo config with the Spend limits is read. */
	readonly baseRef?: string;
}

/**
 * The Spend of one conversation on one model. `key` names the conversation: recording the same key again replaces
 * the earlier entry, so a step that runs again after a restart does not count its calls twice.
 */
export interface SpendEntry {
	readonly key: string;
	readonly runName: string;
	readonly account: SpendAccount;
	readonly provider: string;
	readonly model: string;
	readonly tokens: SpendTokens;
	/** `null` for a Subscription sign-in. */
	readonly cost: number | null;
	/** The lower-case login of the Member whose Personal sign-in paid; `null` when the Instance Credential paid. */
	readonly payer: string | null;
}

export interface SpendFilter {
	/** `YYYY-MM`, UTC. */
	readonly month?: string;
	readonly repo?: string;
	/** Only these Repos (`owner/name`); an empty list matches nothing. */
	readonly repos?: readonly string[];
	readonly agent?: SpendAgent;
	readonly pullRequest?: number;
	/** Only the calls that this Member's Personal sign-in paid for (a GitHub login). */
	readonly payer?: string;
}

/** Spend limits from a Repo config, in US dollars. `undefined` means no limit from the Repo. */
export interface RepoSpendLimits {
	/** Per calendar month (UTC). */
	readonly review?: number | undefined;
	readonly steward?: number | undefined;
	readonly approvals?: number | undefined;
	/** Per pull request, over the whole life of its Steward sessions. */
	readonly stewardPerPullRequest?: number | undefined;
}

/** A Spend limit is reached. `message` says which one and how to raise it, as a clause after "Open Ship stopped: ". */
export interface SpendStop {
	readonly message: string;
	/**
	 * `true` when the limit is not reached, but the Spend left under it is below the expected cost of one Review:
	 * the Review is skipped before it starts.
	 */
	readonly skip?: boolean;
	/**
	 * `true` when the limit is for a calendar month (the Instance limit or a monthly Repo limit): Spend starts again in
	 * the next month. A Run that can wait (a Steward session) pauses at such a limit and does not end.
	 */
	readonly monthly?: boolean;
}

/** The number of earlier Reviews whose mean cost is the expected cost of one Review. */
export const EXPECTED_COST_REVIEWS = 10;

/** The expected cost of one Review in US dollars, and the number of earlier Reviews it is the mean of. */
export interface ExpectedReviewCost {
	readonly cost: number;
	readonly reviews: number;
}

/** The marker of the comment that says a Spend limit stopped an Agent on a head commit, so it is posted once. */
export function spendMarker(agent: SpendAgent, headSha: string): string {
	return `<!-- open-ship-spend: ${agent} ${headSha} -->`;
}

/** What the Spend notice says a Spend limit stopped, for each Agent. */
const STOPPED_RUNS: Record<SpendAgent, string> = { review: "a Review", steward: "the Steward", approvals: "a Classifier run" };

/** The Spend notice: say on the pull request that a Spend limit stopped a Run of `agent`, once per head commit and Agent. */
export async function postSpendNotice(
	forge: Pick<Forge, "listComments" | "postComment">,
	pr: PullRequestRef,
	agent: SpendAgent,
	headSha: string,
	stop: SpendStop,
): Promise<void> {
	await postCommentOnce(forge, pr, spendMarker(agent, headSha), `**Open Ship** did not start ${STOPPED_RUNS[agent]}: ${stop.message}`);
}

/** Answers "may this Run start?" and "may this Run continue?" against the Repo and Instance Spend limits. */
export interface SpendGuard {
	/**
	 * `undefined` when the account may spend. `limits` are the Repo limits when the caller has read the Repo config
	 * already; without them the guard reads them from `account.baseRef`. `reviewLevel`: the Review level of a Review
	 * that is about to start. Then a limit whose Spend left is below the expected cost of one Review also stops it,
	 * with `skip` set.
	 */
	check(account: SpendAccount, limits?: RepoSpendLimits, options?: { readonly reviewLevel?: ReviewLevel }): Promise<SpendStop | undefined>;
}

const AGENT_LABELS: Readonly<Record<SpendAgent, string>> = { review: "Review", steward: "Steward", approvals: "Approvals" };

/** What the Spend guard reads: the current month, the sums of the Spend, and the expected cost of one Review. */
export interface SpendReader {
	month(): string;
	total(filter?: SpendFilter): SpendTotal;
	expectedReviewCost(repo: string, level: ReviewLevel): ExpectedReviewCost | undefined;
}

/**
 * A limit is reached when the Spend is at or above it, so a limit of 0 turns the Agent off. `ledger` is the Spend, or a
 * function that reads it again for each check, as the Instance program does: another node can record Spend at any time.
 * The function gets the Review level of a Review that is about to start, whose expected cost the check needs.
 */
export function createSpendGuard(options: {
	readonly ledger: SpendReader | ((account: SpendAccount, reviewLevel: ReviewLevel | undefined) => Promise<SpendReader>);
	/** The Instance Spend limit in US dollars per calendar month (UTC); `undefined` for no limit. */
	readonly instanceLimit: number | undefined;
	/** The Spend limits of the Repo config on a branch; `undefined` when the Repo has no valid Repo config. */
	readonly repoLimits: (repo: string, ref: string) => Promise<RepoSpendLimits | undefined>;
}): SpendGuard {
	return {
		async check(account, limits, checkOptions) {
			const level = account.agent === "review" ? checkOptions?.reviewLevel : undefined;
			const ledger = typeof options.ledger === "function" ? await options.ledger(account, level) : options.ledger;
			const month = ledger.month();
			const when = `for ${monthName(month)}`;
			const resets = `Spend starts again on ${nextMonthName(month)} (UTC).`;
			// A Repo with no earlier Review at the level has no estimate, so its Review starts as long as no limit is reached.
			const expected = level === undefined ? undefined : ledger.expectedReviewCost(account.repo, level);
			const belowExpected = (left: number): string | undefined =>
				expected !== undefined && level !== undefined && left < expected.cost
					? `has ${usd(left)} left, below the expected cost of one Review (${usd(expected.cost)}, the mean cost of the last ${expected.reviews} ${levelName(level)} Reviews in this Repo)`
					: undefined;
			const instanceLimit = options.instanceLimit;
			if (instanceLimit !== undefined) {
				const spent = ledger.total({ month }).cost ?? 0;
				const raise = `An Operator can raise \`spend_limit\` in the Instance config.`;
				if (spent >= instanceLimit) {
					return {
						message: `the Instance Spend limit ${when} is reached (${usd(spent)} of ${usd(instanceLimit)}). ${resets} ${raise}`,
						monthly: true,
					};
				}
				const below = belowExpected(instanceLimit - spent);
				if (below) return { skip: true, monthly: true, message: `the Instance Spend limit ${when} ${below}. ${resets} ${raise}` };
			}
			const repoLimits =
				limits ?? (account.baseRef === undefined ? undefined : await options.repoLimits(account.repo, account.baseRef));
			const agentLimit = repoLimits?.[account.agent];
			if (agentLimit !== undefined) {
				const spent = ledger.total({ month, repo: account.repo, agent: account.agent }).cost ?? 0;
				const raise = `A maintainer can raise \`spend_limits.${account.agent}\` in \`.open-ship/config.yml\`.`;
				if (spent >= agentLimit) {
					return {
						message: `the ${AGENT_LABELS[account.agent]} Spend limit of this Repo ${when} is reached (${usd(spent)} of ${usd(agentLimit)}). ${resets} ${raise}`,
						monthly: true,
					};
				}
				const below = belowExpected(agentLimit - spent);
				if (below) return { skip: true, monthly: true, message: `the ${AGENT_LABELS[account.agent]} Spend limit of this Repo ${when} ${below}. ${resets} ${raise}` };
			}
			const perPullRequest = repoLimits?.stewardPerPullRequest;
			if (account.agent === "steward" && account.pullRequest !== undefined && perPullRequest !== undefined) {
				const spent =
					ledger.total({ repo: account.repo, agent: "steward", pullRequest: account.pullRequest }).cost ?? 0;
				if (spent >= perPullRequest) {
					return {
						message: `the Steward Spend limit of this pull request is reached (${usd(spent)} of ${usd(perPullRequest)}). A maintainer can raise \`spend_limits.steward_per_pull_request\` in \`.open-ship/config.yml\`.`,
					};
				}
			}
			return undefined;
		},
	};
}

function usd(amount: number): string {
	return `$${amount < 0.01 && amount > 0 ? amount.toFixed(4) : amount.toFixed(2)}`;
}

function levelName(level: ReviewLevel): string {
	return level[0]!.toUpperCase() + level.slice(1);
}

function monthName(month: string): string {
	return new Date(`${month}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

function nextMonthName(month: string): string {
	const start = new Date(`${month}-01T00:00:00Z`);
	start.setUTCMonth(start.getUTCMonth() + 1);
	return `1 ${start.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}`;
}

/** The calendar month (UTC) of a time, as `YYYY-MM`. */
export function monthOf(time: Date): string {
	return time.toISOString().slice(0, 7);
}

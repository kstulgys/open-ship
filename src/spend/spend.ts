// The Spend ledger records the Spend of each model call: the tokens, and the estimated cost in US dollars, against the
// Run, the Agent, the Repo and the calendar month (UTC). A call on a Subscription sign-in records tokens and no cost.
// The ledger is its own SQLite file on the data volume, so the dashboard can sum it by Agent, Repo and month.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
 */
export function createSpendGuard(options: {
	readonly ledger: SpendReader | (() => Promise<SpendReader>);
	/** The Instance Spend limit in US dollars per calendar month (UTC); `undefined` for no limit. */
	readonly instanceLimit: number | undefined;
	/** The Spend limits of the Repo config on a branch; `undefined` when the Repo has no valid Repo config. */
	readonly repoLimits: (repo: string, ref: string) => Promise<RepoSpendLimits | undefined>;
}): SpendGuard {
	return {
		async check(account, limits, checkOptions) {
			const ledger = typeof options.ledger === "function" ? await options.ledger() : options.ledger;
			const month = ledger.month();
			const when = `for ${monthName(month)}`;
			const resets = `Spend starts again on ${nextMonthName(month)} (UTC).`;
			const level = account.agent === "review" ? checkOptions?.reviewLevel : undefined;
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

export class SpendLedger implements SpendReader {
	readonly #db: DatabaseSync;
	readonly #now: () => Date;

	private constructor(db: DatabaseSync, now: () => Date) {
		this.#db = db;
		this.#now = now;
	}

	/** Open the ledger in the data folder. `now` gives the month of each new entry. */
	static open(dataDir: string, now: () => Date = () => new Date()): SpendLedger {
		mkdirSync(dataDir, { recursive: true });
		const db = new DatabaseSync(join(dataDir, "spend.sqlite"));
		db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS spend (
				key TEXT NOT NULL,
				provider TEXT NOT NULL,
				model TEXT NOT NULL,
				run TEXT NOT NULL,
				agent TEXT NOT NULL,
				repo TEXT NOT NULL,
				pull_request INTEGER,
				month TEXT NOT NULL,
				input INTEGER NOT NULL,
				output INTEGER NOT NULL,
				cache_read INTEGER NOT NULL,
				cache_write INTEGER NOT NULL,
				total_tokens INTEGER NOT NULL,
				cost REAL,
				PRIMARY KEY (key, provider, model)
			);
			CREATE INDEX IF NOT EXISTS spend_run ON spend (run);
			CREATE INDEX IF NOT EXISTS spend_month ON spend (month, repo, agent);
			CREATE TABLE IF NOT EXISTS reviews (
				run TEXT PRIMARY KEY,
				repo TEXT NOT NULL,
				level TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS reviews_level ON reviews (repo, level);
		`);
		// A ledger from before Personal sign-ins has no payer column: its entries are the Instance's.
		const columns = db.prepare("PRAGMA table_info(spend)").all() as { name: string }[];
		if (!columns.some((c) => c.name === "payer")) db.exec("ALTER TABLE spend ADD COLUMN payer TEXT");
		return new SpendLedger(db, now);
	}

	/** The current month (UTC), as `YYYY-MM`. */
	month(): string {
		return monthOf(this.#now());
	}

	/** Record or replace an entry. An entry keeps the month of its first record. */
	record(entry: SpendEntry): void {
		const { tokens, account } = entry;
		this.#db
			.prepare(
				`INSERT INTO spend (key, provider, model, run, agent, repo, pull_request, month, input, output, cache_read, cache_write, total_tokens, cost, payer)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (key, provider, model) DO UPDATE SET input = excluded.input, output = excluded.output,
					cache_read = excluded.cache_read, cache_write = excluded.cache_write,
					total_tokens = excluded.total_tokens, cost = excluded.cost, payer = excluded.payer`,
			)
			.run(
				entry.key,
				entry.provider,
				entry.model,
				entry.runName,
				account.agent,
				account.repo.toLowerCase(),
				account.pullRequest ?? null,
				this.month(),
				tokens.input,
				tokens.output,
				tokens.cacheRead,
				tokens.cacheWrite,
				tokens.totalTokens,
				entry.cost,
				entry.payer?.toLowerCase() ?? null,
			);
	}

	/**
	 * Record a Review that completed: it ran its Lenses and posted its Findings. Its Spend is the Spend of its Run.
	 * Recording the same Run again changes nothing.
	 */
	recordReview(runName: string, repo: string, level: ReviewLevel): void {
		this.#db.prepare("INSERT OR IGNORE INTO reviews (run, repo, level) VALUES (?, ?, ?)").run(runName, repo.toLowerCase(), level);
	}

	/**
	 * The expected cost of one Review: the mean cost of the last 10 (`EXPECTED_COST_REVIEWS`) completed Reviews of the Review
	 * level in the Repo. A Review with no cost (a Personal or Subscription sign-in paid for all of it) does not count.
	 * `undefined` when the Repo has no such Review.
	 */
	expectedReviewCost(repo: string, level: ReviewLevel): ExpectedReviewCost | undefined {
		const row = this.#db
			.prepare(
				`SELECT AVG(cost) AS cost, COUNT(*) AS reviews FROM (
					SELECT cost FROM (
						SELECT reviews.rowid AS id, (SELECT SUM(spend.cost) FROM spend WHERE spend.run = reviews.run) AS cost
						FROM reviews WHERE reviews.repo = ? AND reviews.level = ?
					) WHERE cost IS NOT NULL ORDER BY id DESC LIMIT ?
				)`,
			)
			.get(repo.toLowerCase(), level, EXPECTED_COST_REVIEWS) as { cost: number | null; reviews: number };
		return row.cost === null || Number(row.reviews) === 0 ? undefined : { cost: Number(row.cost), reviews: Number(row.reviews) };
	}

	/** The Spend of one Run. */
	run(runName: string): SpendTotal {
		return this.#sum("run = ?", [runName]);
	}

	/** The Spend of every entry that matches the filter. */
	total(filter: SpendFilter = {}): SpendTotal {
		const where: string[] = [];
		const values: (string | number)[] = [];
		if (filter.month !== undefined) where.push("month = ?") && values.push(filter.month);
		if (filter.repo !== undefined) where.push("repo = ?") && values.push(filter.repo.toLowerCase());
		if (filter.repos !== undefined) {
			where.push(filter.repos.length === 0 ? "1 = 0" : `repo IN (${filter.repos.map(() => "?").join(", ")})`);
			values.push(...filter.repos.map((repo) => repo.toLowerCase()));
		}
		if (filter.agent !== undefined) where.push("agent = ?") && values.push(filter.agent);
		if (filter.pullRequest !== undefined) where.push("pull_request = ?") && values.push(filter.pullRequest);
		if (filter.payer !== undefined) where.push("payer = ?") && values.push(filter.payer.toLowerCase());
		return this.#sum(where.length > 0 ? where.join(" AND ") : "1 = 1", values);
	}

	close(): void {
		this.#db.close();
	}

	#sum(where: string, values: (string | number)[]): SpendTotal {
		const row = this.#db
			.prepare(
				`SELECT COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
					COALESCE(SUM(cache_read), 0) AS cacheRead, COALESCE(SUM(cache_write), 0) AS cacheWrite,
					COALESCE(SUM(total_tokens), 0) AS totalTokens, SUM(cost) AS cost
				FROM spend WHERE ${where}`,
			)
			.get(...values) as Record<string, number | null>;
		return {
			input: Number(row.input),
			output: Number(row.output),
			cacheRead: Number(row.cacheRead),
			cacheWrite: Number(row.cacheWrite),
			totalTokens: Number(row.totalTokens),
			cost: row.cost === null ? null : Number(row.cost),
		};
	}
}

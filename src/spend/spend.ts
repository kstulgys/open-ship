// The Spend ledger records the Spend of each model call: the tokens, and the estimated cost in US dollars, against the
// Run, the Agent, the Repo and the calendar month (UTC). A call on a Subscription sign-in records tokens and no cost.
// The ledger is its own SQLite file on the data volume, so the dashboard can sum it by Agent, Repo and month.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
}

export interface SpendFilter {
	/** `YYYY-MM`, UTC. */
	readonly month?: string;
	readonly repo?: string;
	readonly agent?: SpendAgent;
	readonly pullRequest?: number;
}

/** The calendar month (UTC) of a time, as `YYYY-MM`. */
export function monthOf(time: Date): string {
	return time.toISOString().slice(0, 7);
}

export class SpendLedger {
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
		`);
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
				`INSERT INTO spend (key, provider, model, run, agent, repo, pull_request, month, input, output, cache_read, cache_write, total_tokens, cost)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (key, provider, model) DO UPDATE SET input = excluded.input, output = excluded.output,
					cache_read = excluded.cache_read, cache_write = excluded.cache_write,
					total_tokens = excluded.total_tokens, cost = excluded.cost`,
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
			);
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
		if (filter.agent !== undefined) where.push("agent = ?") && values.push(filter.agent);
		if (filter.pullRequest !== undefined) where.push("pull_request = ?") && values.push(filter.pullRequest);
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

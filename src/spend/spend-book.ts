// The Spend book: the Spend entries and the completed Reviews of one Instance, as plain data. The Instance aggregate of
// the Instance program keeps these rows, and the Spend limits and the dashboard read them through this book.
import type { ReviewLevel } from "../instance-config/instance-config.ts";
import {
	EXPECTED_COST_REVIEWS,
	type ExpectedReviewCost,
	monthOf,
	type SpendEntry,
	type SpendFilter,
	type SpendReader,
	type SpendTotal,
} from "./spend.ts";

/** One stored Spend entry: the Spend of one conversation on one model, in the month of its first record. */
export interface SpendRow {
	readonly key: string;
	readonly provider: string;
	readonly model: string;
	readonly run: string;
	readonly agent: string;
	/** `owner/name`, in lower case. */
	readonly repo: string;
	readonly pullRequest: number | null;
	/** `YYYY-MM`, UTC. */
	readonly month: string;
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
	/** `null` for a Subscription sign-in. */
	readonly cost: number | null;
	/** The lower-case login of the Member whose Personal sign-in paid; `null` when the Instance Credential paid. */
	readonly payer: string | null;
}

/** A completed Review: its Run, its Repo (lower case) and its Review level. */
export interface ReviewRow {
	readonly run: string;
	readonly repo: string;
	readonly level: string;
}

/** The rows of a Spend book, by the key of each row (`rowKey`). */
export type SpendRows = Readonly<Record<string, SpendRow>>;

/** The key of the row of an entry: an entry replaces the row of the same conversation and model. */
export function rowKey(entry: { readonly key: string; readonly provider: string; readonly model: string }): string {
	return JSON.stringify([entry.key, entry.provider, entry.model]);
}

/**
 * The row that recording `entry` in `month` leaves, given the row of the same key before (if any). As in the ledger
 * file, a row keeps the month and the account of its first record; the tokens, the cost and the payer are replaced.
 */
export function recordedRow(before: SpendRow | undefined, entry: SpendEntry, month: string): SpendRow {
	const { tokens } = entry;
	const replaced = {
		input: tokens.input,
		output: tokens.output,
		cacheRead: tokens.cacheRead,
		cacheWrite: tokens.cacheWrite,
		totalTokens: tokens.totalTokens,
		cost: entry.cost,
		payer: entry.payer?.toLowerCase() ?? null,
	};
	if (before) return { ...before, ...replaced };
	return {
		key: entry.key,
		provider: entry.provider,
		model: entry.model,
		run: entry.runName,
		agent: entry.account.agent,
		repo: entry.account.repo.toLowerCase(),
		pullRequest: entry.account.pullRequest ?? null,
		month,
		...replaced,
	};
}

/** A row that replaces `before`: the tokens, the cost and the payer of `next`, with the month and account of `before`. */
export function keepFirst(before: SpendRow, next: SpendRow): SpendRow {
	const { input, output, cacheRead, cacheWrite, totalTokens, cost, payer } = next;
	return { ...before, input, output, cacheRead, cacheWrite, totalTokens, cost, payer };
}

const NO_SPEND: SpendTotal = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: null };

function sum(rows: Iterable<SpendRow>): SpendTotal {
	let total = { ...NO_SPEND };
	for (const row of rows) {
		total = {
			input: total.input + row.input,
			output: total.output + row.output,
			cacheRead: total.cacheRead + row.cacheRead,
			cacheWrite: total.cacheWrite + row.cacheWrite,
			totalTokens: total.totalTokens + row.totalTokens,
			// As SQL SUM: no cost when no row has one.
			cost: row.cost === null ? total.cost : (total.cost ?? 0) + row.cost,
		};
	}
	return total;
}

/** The Spend of one Instance, read from its rows. */
export class SpendBook implements SpendReader {
	readonly #rows: readonly SpendRow[];
	readonly #reviews: readonly ReviewRow[];
	readonly #now: () => Date;

	/** `reviews`: the completed Reviews, oldest first. `now` gives the current month. */
	constructor(rows: SpendRows, reviews: readonly ReviewRow[], now: () => Date = () => new Date()) {
		this.#rows = Object.values(rows);
		this.#reviews = reviews;
		this.#now = now;
	}

	month(): string {
		return monthOf(this.#now());
	}

	/** The rows of one conversation, one for each model it called. */
	rows(key: string): readonly SpendRow[] {
		return this.#rows.filter((row) => row.key === key);
	}

	/** The Spend of one Run. */
	run(runName: string): SpendTotal {
		return sum(this.#rows.filter((row) => row.run === runName));
	}

	total(filter: SpendFilter = {}): SpendTotal {
		const repos = filter.repos?.map((repo) => repo.toLowerCase());
		const repo = filter.repo?.toLowerCase();
		const payer = filter.payer?.toLowerCase();
		return sum(
			this.#rows.filter(
				(row) =>
					(filter.month === undefined || row.month === filter.month) &&
					(repo === undefined || row.repo === repo) &&
					(repos === undefined || repos.includes(row.repo)) &&
					(filter.agent === undefined || row.agent === filter.agent) &&
					(filter.pullRequest === undefined || row.pullRequest === filter.pullRequest) &&
					(payer === undefined || row.payer === payer),
			),
		);
	}

	/**
	 * The mean cost of the last `EXPECTED_COST_REVIEWS` completed Reviews of the Review level in the Repo. A Review with no
	 * cost does not count. `undefined` when the Repo has no such Review.
	 */
	expectedReviewCost(repo: string, level: ReviewLevel): ExpectedReviewCost | undefined {
		const name = repo.toLowerCase();
		const costs: number[] = [];
		for (let i = this.#reviews.length - 1; i >= 0 && costs.length < EXPECTED_COST_REVIEWS; i--) {
			const review = this.#reviews[i]!;
			if (review.repo !== name || review.level !== level) continue;
			const cost = this.run(review.run).cost;
			if (cost !== null) costs.push(cost);
		}
		if (costs.length === 0) return undefined;
		return { cost: costs.reduce((a, b) => a + b, 0) / costs.length, reviews: costs.length };
	}
}

// The Spend, the Personal sign-ins, the Subscription sign-ins and the GitHub App of an Instance, kept in its Instance
// aggregate and, for the Spend, in one Spend month aggregate for each month. The Spend guard reads the aggregates again
// for each check, because another node can record Spend at any time. `latest` keeps what this process read or
// wrote last, for a reader that cannot wait, such as a test.
import { randomUUID } from "node:crypto";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { newSessionKey } from "../dashboard/session.ts";
import type { ReviewLevel } from "../instance-config/instance-config.ts";
import type { SignInRecords } from "../models/personal-sign-ins.ts";
import { type Sealed, type SealedCell, SealedRecord, Sealer, SignInStore, SignInStoreError } from "../models/sign-in-store.ts";
import type { AppConversion } from "../forge/setup.ts";
import type { StoredGitHubApp } from "../instance-config/instance-config.ts";
import { pullRequestOfKey } from "../approvals/records.ts";
import { keepFirst, type ReviewRow, recordedRow, rowKey, SpendBook, type SpendRow } from "../spend/spend-book.ts";
import { createSpendGuard, EXPECTED_COST_REVIEWS, monthOf, type RepoSpendLimits, type SpendEntry, type SpendGuard } from "../spend/spend.ts";
import {
	INITIAL_INSTANCE_STATE,
	ClaimDeviceId,
	ClaimSessionKey,
	type InstanceAggregate,
	instanceAggregateId,
	type InstanceState,
	NoteSpendMonth,
	RecordSpend,
	SetGitHubApp,
	WriteSignIn,
	WriteSubscriptionSignIns,
} from "./instance-aggregate.ts";
import type { InstanceId } from "./instance-id.ts";
import {
	INITIAL_SPEND_MONTH,
	RecordMonthReview,
	RecordMonthSpend,
	type SpendMonth,
	spendIndexKey,
	spendMonthId,
	type SpendMonthState,
} from "./spend-month.ts";

type Instances = Context.Service.Shape<typeof InstanceAggregate>;
type Months = Context.Service.Shape<typeof SpendMonth>;
type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;

/** Which months a read of the Spend reads again, apart from the current and the previous month. */
export interface SpendScope {
	/** The pull request (`number`: `null` for Spend of no pull request) whose Spend of every month the read needs. */
	readonly pullRequest?: { readonly repo: string; readonly number: number | null };
	/** Every month that has Spend, as the dashboard needs. */
	readonly all?: boolean;
	/**
	 * The Repo and the Review level of a Review whose expected cost the read needs. The read goes back one month at a
	 * time, from the newest month of the Repo in the index, until it has `EXPECTED_COST_REVIEWS` Reviews with a cost
	 * at that level, or no month is left.
	 */
	readonly review?: { readonly repo: string; readonly level: ReviewLevel };
}

/** The Spend of one Instance in its Spend month aggregates. */
export interface InstanceSpend {
	/**
	 * The Spend as the aggregates hold it now: the current and the previous month, and the months of `scope`. The book
	 * also holds the other months as this process last read or wrote them.
	 */
	read(scope?: SpendScope): Promise<SpendBook>;
	/** The Spend as this process last read or wrote it. */
	latest(): SpendBook;
	record(entry: SpendEntry): Promise<void>;
	/** Record a completed Review, whose Spend counts in the expected cost of one Review. */
	recordReview(runName: string, repo: string, level: ReviewLevel): Promise<void>;
	/**
	 * The Spend limits of the Instance config and of each Repo config, over the Spend that the aggregates hold.
	 * `repoLimits` reads the Spend limits of a Repo config: each caller reads them on the Forge External System.
	 */
	guard(repoLimits: (repo: string, ref: string) => Promise<RepoSpendLimits | undefined>): SpendGuard;
}

/** Where an Instance keeps its Spend and its Personal sign-ins: its Instance aggregate and its Spend month aggregates. */
export interface InstanceStoreOptions {
	readonly instance: InstanceId;
	readonly instances: Instances;
	readonly months: Months;
	readonly run: RunPromise;
	/** The time that sets the month of each new Spend entry. */
	readonly now: () => Date;
	/** The Instance Spend limit in US dollars per calendar month (UTC); `undefined` for no limit. */
	readonly instanceLimit: number | undefined;
}

function readState(options: Pick<InstanceStoreOptions, "instance" | "instances" | "run">): Promise<InstanceState> {
	return options.run(options.instances.get(instanceAggregateId(options.instance))).then(
		(state) => (state as InstanceState | undefined) ?? INITIAL_INSTANCE_STATE,
	);
}

/** The month (`YYYY-MM`) before `month`. */
function previousMonth(month: string): string {
	const [year = 0, number = 1] = month.split("-").map(Number);
	return number === 1 ? `${year - 1}-12` : `${year}-${String(number - 1).padStart(2, "0")}`;
}

/** The pull request of a conversation key or a Run name (`owner/repo#n/...`), as the Spend index names it. */
function pullRequestOfRun(key: string): SpendScope["pullRequest"] {
	const end = key.indexOf("/", key.indexOf("#"));
	const ref = end < 0 ? undefined : pullRequestOfKey(key.slice(0, end));
	return ref && { repo: `${ref.repo.owner}/${ref.repo.name}`, number: ref.number };
}

/** The aggregates that keep the Spend of an Instance. */
export interface SpendStores {
	readonly instance: InstanceId;
	readonly instances: Instances;
	readonly months: Months;
}

/** Where a write of one Spend row or one Review left it. */
export interface SpendPlace {
	/** The month whose Spend month aggregate keeps it; `undefined`: the Instance aggregate, where release 0.4.0 put it. */
	readonly month: string | undefined;
	/** It was there before the write. */
	readonly before: boolean;
	/** The Instance aggregate as the caller read it, with the write applied, for the next write. */
	readonly index: InstanceState;
}

/** `index` with `month` in the index of the Spend months of `pullRequest` (`spendIndexKey`). */
function withMonth(index: InstanceState, pullRequest: string, month: string): InstanceState {
	const noted = index.spendMonths?.[pullRequest] ?? [];
	return noted.includes(month) ? index : { ...index, spendMonths: { ...index.spendMonths, [pullRequest]: [...noted, month] } };
}

/**
 * Note `month` in the index of the Spend months of `pullRequest` (`spendIndexKey`) in the Instance aggregate, unless
 * `index`, the Instance aggregate as the caller read it, has it already.
 */
function noteMonth(stores: SpendStores, index: InstanceState, pullRequest: string, month: string) {
	return index.spendMonths?.[pullRequest]?.includes(month)
		? Effect.succeed(index)
		: stores.instances
				.send(new NoteSpendMonth({ instance: instanceAggregateId(stores.instance), pullRequest, month }))
				.pipe(Effect.as(withMonth(index, pullRequest, month)));
}

/**
 * Record `row`, the Spend of one conversation on one model, where the conversation keeps its row. A conversation that
 * release 0.4.0 started keeps its row in the Instance aggregate. Any other conversation keeps its row in the month of
 * its first record: the index of its pull request names that month. A new conversation goes to `row.month`, and the
 * index gets that month. `index` is the Instance aggregate as the caller read it, and `readMonth` reads a Spend
 * month aggregate. `newOnly`: write nothing for a row that is there already.
 */
export function recordSpendRow(
	stores: SpendStores,
	index: InstanceState,
	readMonth: (month: string) => Effect.Effect<SpendMonthState, unknown, RuntimeContext>,
	row: SpendRow,
	options: { readonly newOnly?: boolean } = {},
): Effect.Effect<SpendPlace, unknown, RuntimeContext> {
	return Effect.gen(function* () {
		const key = rowKey(row);
		const kept = index.spend[key];
		if (kept !== undefined) {
			if (options.newOnly) return { month: undefined, before: true, index };
			yield* stores.instances.send(new RecordSpend({ instance: instanceAggregateId(stores.instance), row }));
			return { month: undefined, before: true, index: { ...index, spend: { ...index.spend, [key]: keepFirst(kept, row) } } };
		}
		const pullRequest = spendIndexKey(row.repo, row.pullRequest);
		const noted = index.spendMonths?.[pullRequest] ?? [];
		const states = yield* Effect.forEach(noted, readMonth, { concurrency: "unbounded" });
		const found = noted.find((_, i) => states[i]!.spend[key] !== undefined);
		const month = found ?? row.month;
		if (found !== undefined && options.newOnly) return { month, before: true, index };
		const next = yield* noteMonth(stores, index, pullRequest, month);
		yield* stores.months.send(new RecordMonthSpend({ spendMonth: spendMonthId(stores.instance, month), row: { ...row, month } }));
		return { month, before: found !== undefined, index: next };
	});
}

/**
 * Record a completed Review in the Spend month aggregate of its month, and note that month in the index of its pull
 * request, so that a read of every month, or of the months of the Repo, finds the Review. A Review that release 0.4.0
 * recorded in the Instance aggregate stays there and is not recorded again. `pullRequest`: the number of the pull
 * request of the Review. `index` is the Instance aggregate as the caller read it.
 */
export function recordReviewRow(
	stores: SpendStores,
	index: InstanceState,
	review: ReviewRow & { readonly month: string },
	pullRequest: number | null,
): Effect.Effect<SpendPlace, unknown, RuntimeContext> {
	return Effect.gen(function* () {
		if (index.reviews.some((r) => r.run === review.run)) return { month: undefined, before: true, index };
		const next = yield* noteMonth(stores, index, spendIndexKey(review.repo, pullRequest), review.month);
		yield* stores.months.send(new RecordMonthReview({ spendMonth: spendMonthId(stores.instance, review.month), review }));
		return { month: review.month, before: false, index: next };
	});
}

export function instanceSpend(options: InstanceStoreOptions): InstanceSpend {
	const current = () => monthOf(options.now());
	let index: InstanceState = INITIAL_INSTANCE_STATE;
	/** Each month as this process last read or wrote it. */
	const months = new Map<string, SpendMonthState>();
	const bookOf = () => {
		const rows: Record<string, SpendRow> = { ...index.spend };
		const reviews: ReviewRow[] = [...index.reviews];
		// A Review that is in the Instance aggregate and in a month, or in two months, counts once, where it is first.
		const runs = new Set(reviews.map((review) => review.run));
		for (const month of [...months.keys()].sort()) {
			const state = months.get(month)!;
			Object.assign(rows, state.spend);
			for (const review of state.reviews) {
				if (runs.has(review.run)) continue;
				runs.add(review.run);
				reviews.push(review);
			}
		}
		return new SpendBook(rows, reviews, options.now);
	};
	let latest = bookOf();
	const monthsOf = (key: string) => index.spendMonths?.[key] ?? [];
	const readIndex = async () => {
		index = await readState(options);
	};
	const stores: SpendStores = options;
	/** Read the Spend month aggregate of `month`, and keep it in `months`. */
	const readMonth = (month: string) =>
		options.months.get(spendMonthId(options.instance, month)).pipe(
			Effect.map((state) => (state as SpendMonthState | undefined) ?? INITIAL_SPEND_MONTH),
			Effect.tap((state) => Effect.sync(() => months.set(month, state))),
		);
	const readMonths = (list: Iterable<string>) => Promise.all([...new Set(list)].map((month) => options.run(readMonth(month))));
	const read = async (scope: SpendScope = {}) => {
		await readIndex();
		const now = current();
		const wanted = new Set([now, previousMonth(now)]);
		if (scope.all) for (const list of Object.values(index.spendMonths ?? {})) for (const month of list) wanted.add(month);
		if (scope.pullRequest) for (const month of monthsOf(spendIndexKey(scope.pullRequest.repo, scope.pullRequest.number))) wanted.add(month);
		await readMonths(wanted);
		if (scope.review) {
			const { level } = scope.review;
			const repo = scope.review.repo.toLowerCase();
			const ofRepo = Object.entries(index.spendMonths ?? {}).filter(([key]) => key === repo || key.startsWith(`${repo}#`));
			const earlier = [...new Set(ofRepo.flatMap(([, list]) => list))].filter((month) => !wanted.has(month)).sort().reverse();
			for (const month of earlier) {
				if ((bookOf().expectedReviewCost(repo, level)?.reviews ?? 0) >= EXPECTED_COST_REVIEWS) break;
				await readMonths([month]);
			}
		}
		latest = bookOf();
		return latest;
	};
	return {
		read,
		latest: () => latest,
		async record(entry) {
			await readIndex();
			const row = recordedRow(undefined, entry, current());
			const place = await options.run(recordSpendRow(stores, index, readMonth, row));
			index = place.index;
			if (place.month !== undefined) {
				const key = rowKey(row);
				const before = months.get(place.month) ?? INITIAL_SPEND_MONTH;
				const kept = before.spend[key];
				months.set(place.month, { ...before, spend: { ...before.spend, [key]: kept ? keepFirst(kept, row) : { ...row, month: place.month } } });
			}
			latest = bookOf();
		},
		async recordReview(runName, repo, level) {
			await readIndex();
			const review = { run: runName, repo: repo.toLowerCase(), level, month: current() };
			const place = await options.run(recordReviewRow(stores, index, review, pullRequestOfRun(runName)?.number ?? null));
			index = place.index;
			const before = months.get(review.month) ?? INITIAL_SPEND_MONTH;
			if (place.month !== undefined && !before.reviews.some((r) => r.run === runName)) {
				months.set(review.month, { ...before, reviews: [...before.reviews, review] });
			}
			latest = bookOf();
		},
		guard: (repoLimits) =>
			createSpendGuard({
				ledger: (account, level) =>
					read({
						pullRequest: { repo: account.repo, number: account.pullRequest ?? null },
						...(level !== undefined && { review: { repo: account.repo, level } }),
					}),
				instanceLimit: options.instanceLimit,
				repoLimits,
			}),
	};
}

/** The Spend recorded in the conversation `key` (`owner/repo#n/...`), one row for each model it called. */
export async function conversationRows(spend: InstanceSpend, key: string): Promise<readonly SpendRow[]> {
	const pullRequest = pullRequestOfRun(key);
	return (await spend.read(pullRequest === undefined ? {} : { pullRequest })).rows(key);
}

/**
 * The device ID of an Instance, which some sign-in flows send: the first call keeps a new random ID in the Instance
 * aggregate, and every later call, on any node, gets that ID.
 */
export function deviceIdOf(options: Pick<InstanceStoreOptions, "instance" | "instances" | "run">): () => Promise<string> {
	const id = instanceAggregateId(options.instance);
	return claimOnce(() =>
		options.run(options.instances.send(new ClaimDeviceId({ instance: id, candidate: randomUUID() }))).then((receipt) => receipt.reply.deviceId),
	);
}

/**
 * The key that signs the dashboard sessions of an Instance: the first call keeps a new random key in the Instance
 * aggregate, and every later call, on any node, gets that key.
 */
export function sessionKeyOf(options: Pick<InstanceStoreOptions, "instance" | "instances" | "run">): () => Promise<string> {
	const id = instanceAggregateId(options.instance);
	return claimOnce(() =>
		options.run(options.instances.send(new ClaimSessionKey({ instance: id, candidate: newSessionKey() }))).then((receipt) => receipt.reply.sessionKey),
	);
}

/** `claim` once: later calls get its value. A failed claim is tried again at the next call. */
function claimOnce(claim: () => Promise<string>): () => Promise<string> {
	let kept: Promise<string> | undefined;
	return () => {
		kept ??= claim();
		kept.catch(() => {
			kept = undefined;
		});
		return kept;
	};
}

/** The Personal sign-ins of an Instance, sealed, in its Instance aggregate. */
export function signInRecords(options: Pick<InstanceStoreOptions, "instance" | "instances" | "run">): SignInRecords {
	const id = instanceAggregateId(options.instance);
	return {
		async logins() {
			const { signIns } = await readState(options);
			return Object.keys(signIns).filter((login) => signIns[login]?.sealed !== undefined);
		},
		async read(login) {
			const record = (await readState(options)).signIns[login];
			return { revision: record?.revision ?? 0, sealed: record?.sealed as Sealed | undefined };
		},
		write: (login, revision, sealed) =>
			options.run(
				options.instances.send(new WriteSignIn({ instance: id, login, revision, ...(sealed !== undefined && { sealed }) })).pipe(
					Effect.as(true),
					Effect.catchTag("StaleSignIn", () => Effect.succeed(false)),
				),
			),
	};
}


/** The record of the Subscription sign-ins of an Instance, in its Instance aggregate. */
export function subscriptionSignInCell(options: Pick<InstanceStoreOptions, "instance" | "instances" | "run">): SealedCell {
	const id = instanceAggregateId(options.instance);
	return {
		async read() {
			const record = (await readState(options)).subscriptionSignIns;
			return { revision: record?.revision ?? 0, ...(record?.sealed !== undefined && { sealed: record.sealed as Sealed }) };
		},
		write: (revision, sealed) =>
			options.run(
				options.instances.send(new WriteSubscriptionSignIns({ instance: id, revision, ...(sealed !== undefined && { sealed }) })).pipe(
					Effect.as(true),
					Effect.catchTag("StaleSignIn", () => Effect.succeed(false)),
				),
			),
	};
}

/** The Subscription sign-ins of an Instance in its Instance aggregate, sealed with `secret`, the sign-in key. */
export function subscriptionSignInStore(options: Pick<InstanceStoreOptions, "instance" | "instances" | "run">, secret: string): SignInStore {
	return new SignInStore(new SealedRecord(subscriptionSignInCell(options), secret, "the Subscription sign-ins in the Instance aggregate"));
}

/** The GitHub App that the setup page keeps in the Instance aggregate of an Instance, with its keys sealed. */
export interface GitHubAppStore {
	/** The app with its keys opened; `undefined` when setup has not kept one. Rejects when the key cannot open the keys. */
	read(): Promise<StoredGitHubApp | undefined>;
	/** Keep `app` from GitHub, unless the Instance has an app already. `false`: it has one, and `app` is not kept. */
	save(app: AppConversion): Promise<boolean>;
}

/** The keys of a GitHub App, as they are sealed together. */
interface GitHubAppKeys {
	readonly privateKey: string;
	readonly webhookSecret: string;
	readonly clientSecret?: string;
}

/** The GitHub App of an Instance in its Instance aggregate, with its keys sealed with `secret`, the sign-in key. */
export function githubAppStore(options: Pick<InstanceStoreOptions, "instance" | "instances" | "run">, secret: string): GitHubAppStore {
	const id = instanceAggregateId(options.instance);
	const sealer = new Sealer(secret);
	return {
		async read() {
			const record = (await readState(options)).githubApp;
			if (record === undefined) return undefined;
			let keys: GitHubAppKeys;
			try {
				keys = await sealer.open<GitHubAppKeys>(record.sealed as Sealed);
			} catch (error) {
				throw new SignInStoreError("cannot decrypt the GitHub App in the Instance aggregate: the key is wrong or the record is damaged", { cause: error });
			}
			return {
				appId: record.appId,
				privateKey: keys.privateKey,
				webhookSecret: keys.webhookSecret,
				...(record.clientId !== undefined && { clientId: record.clientId }),
				...(keys.clientSecret !== undefined && { clientSecret: keys.clientSecret }),
			};
		},
		async save(app) {
			const keys: GitHubAppKeys = { privateKey: app.pem, webhookSecret: app.webhook_secret, clientSecret: app.client_secret };
			const record = {
				appId: app.id,
				...(app.slug ? { slug: app.slug } : {}),
				clientId: app.client_id,
				htmlUrl: app.html_url,
				sealed: await sealer.seal(keys),
			};
			return options.run(
				options.instances.send(new SetGitHubApp({ instance: id, app: record })).pipe(
					Effect.as(true),
					Effect.catchTag("GitHubAppExists", () => Effect.succeed(false)),
				),
			);
		},
	};
}

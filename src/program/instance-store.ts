// The Spend, the Personal sign-ins, the Subscription sign-ins and the GitHub App of an Instance, kept in its Instance
// aggregate. The Spend guard reads the aggregate
// again for each check, because another node can record Spend at any time. `latest` keeps what this process read or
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
import { recordedRow, SpendBook } from "../spend/spend-book.ts";
import { createSpendGuard, type RepoSpendLimits, type SpendEntry, type SpendGuard } from "../spend/spend.ts";
import {
	INITIAL_INSTANCE_STATE,
	ClaimDeviceId,
	ClaimSessionKey,
	type InstanceAggregate,
	instanceAggregateId,
	type InstanceState,
	RecordReview,
	RecordSpend,
	SetGitHubApp,
	WriteSignIn,
	WriteSubscriptionSignIns,
} from "./instance-aggregate.ts";
import type { InstanceId } from "./instance-id.ts";

type Instances = Context.Service.Shape<typeof InstanceAggregate>;
type RunPromise = <A>(effect: Effect.Effect<A, unknown, RuntimeContext>) => Promise<A>;

/** The Spend of one Instance in its Instance aggregate. */
export interface InstanceSpend {
	/** The Spend as the aggregate holds it now. */
	read(): Promise<SpendBook>;
	/** The Spend as this process last read or wrote it. */
	latest(): SpendBook;
	record(entry: SpendEntry): Promise<void>;
	/** Record a completed Review, whose Spend counts in the expected cost of one Review. */
	recordReview(runName: string, repo: string, level: ReviewLevel): Promise<void>;
	/**
	 * The Spend limits of the Instance config and of each Repo config, over the Spend that the aggregate holds.
	 * `repoLimits` reads the Spend limits of a Repo config: each caller reads them on the Forge External System.
	 */
	guard(repoLimits: (repo: string, ref: string) => Promise<RepoSpendLimits | undefined>): SpendGuard;
}

/** Where an Instance keeps its Spend and its Personal sign-ins: its Instance aggregate. */
export interface InstanceStoreOptions {
	readonly instance: InstanceId;
	readonly instances: Instances;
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

export function instanceSpend(options: InstanceStoreOptions): InstanceSpend {
	const id = instanceAggregateId(options.instance);
	const bookOf = (state: InstanceState) => new SpendBook(state.spend, state.reviews, options.now);
	let latest = bookOf(INITIAL_INSTANCE_STATE);
	const read = async () => {
		latest = bookOf(await readState(options));
		return latest;
	};
	return {
		read,
		latest: () => latest,
		async record(entry) {
			const row = recordedRow(undefined, entry, latest.month());
			await options.run(options.instances.send(new RecordSpend({ instance: id, row })));
			await read();
		},
		async recordReview(runName, repo, level) {
			await options.run(options.instances.send(new RecordReview({ instance: id, review: { run: runName, repo: repo.toLowerCase(), level, month: latest.month() } })));
			await read();
		},
		guard: (repoLimits) => createSpendGuard({ ledger: read, instanceLimit: options.instanceLimit, repoLimits }),
	};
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

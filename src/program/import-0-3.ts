// Import from 0.3: the `import-0.3` command of an Operator who moves an Instance from 0.3 to the Instance program. A 0.3
// Instance keeps each Personal sign-in in a sealed file under `personal-sign-ins/`, the Subscription sign-ins of
// `open-ship login` in the sealed file `sign-ins.enc`, and its Spend in `spend.sqlite`, all in the data folder. The
// import reads them. It writes the sign-ins into the Instance aggregate, and the Spend of the current calendar month (UTC)
// into the Spend month aggregate of that month, so that Members and the Operator do not sign in again and the monthly
// Spend limits stay correct.
//
// The Runs, the Durable records (such as the Findings records) and the sleeping Runs in `state.sqlite` stay behind: an
// open pull request gets a new Review at its next push or Command. The import counts them, so that the Operator sees
// what stays behind.
//
// The import writes nothing twice. A Spend entry keeps its key with the prefix `0.3/`, so a Run of the Instance program
// with the same name does not replace it, and a second import finds it. A Spend entry or a Review that an import of
// release 0.4.0 wrote into the Instance aggregate stays there, and this import does not write it again. A Member who has a sign-in record in the Instance
// aggregate (connected, imported or disconnected) keeps it, and so do Subscription sign-ins that the aggregate has.
//
// The sign-in key of the 0.3 Instance opens the sealed sign-ins. When the Instance has another sign-in key, such as an
// Instance of a stack that gives each Instance its own key, the import seals each sign-in again with that key.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import type { Sealed } from "../models/sign-in-store.ts";
import { Sealer } from "../models/sign-in-store.ts";
import type { CommandOutput } from "../operator-commands.ts";
import type { ReviewRow, SpendRow } from "../spend/spend-book.ts";
import { monthOf } from "../spend/spend.ts";
import { INITIAL_INSTANCE_STATE, InstanceAggregate, type InstanceState, instanceAggregateId, WriteSignIn, WriteSubscriptionSignIns } from "./instance-aggregate.ts";
import type { InstanceId } from "./instance-id.ts";
import { recordReviewRow, recordSpendRow } from "./instance-store.ts";
import { INITIAL_SPEND_MONTH, SpendMonth, spendMonthId, type SpendMonthState } from "./spend-month.ts";

/** The prefix of the key and the Run of each imported Spend entry. */
export const IMPORT_PREFIX = "0.3/";

const SPEND_FILE = "spend.sqlite";
const SIGN_INS_FOLDER = "personal-sign-ins";
const STATE_FILE = "state.sqlite";
const SUBSCRIPTION_FILE = "sign-ins.enc";
const SIGN_IN_SUFFIX = ".enc";

/** What a 0.3 data folder holds for the import. */
interface DataFolder {
	/** The Spend entries of the month, with the import prefix. */
	readonly spend: readonly SpendRow[];
	/** The number of Spend entries of other months. */
	readonly otherMonths: number;
	/** The completed Reviews whose Spend is in `spend`, with the import prefix. */
	readonly reviews: readonly ReviewRow[];
	readonly signIns: readonly { readonly login: string; readonly sealed: Sealed }[];
	/** The Subscription sign-ins of `open-ship login`, sealed together, when the folder has them. */
	readonly subscriptionSignIns: Sealed | undefined;
	/** The Runs, and the Runs of them that sleep or wait, in `state.sqlite`. */
	readonly runs: number;
	readonly sleeping: number;
}

/** The folder is not a 0.3 data folder, or the import cannot use it. */
class ImportError extends Error {}

function readSpend(folder: string, month: string): Pick<DataFolder, "spend" | "otherMonths" | "reviews"> {
	const file = join(folder, SPEND_FILE);
	if (!existsSync(file)) return { spend: [], otherMonths: 0, reviews: [] };
	const db = new Database(file, { readonly: true });
	try {
		// A ledger from before Personal sign-ins has no payer column: the Instance paid for its entries.
		const columns = db.prepare("PRAGMA table_info(spend)").all() as { name: string }[];
		const payer = columns.some((c) => c.name === "payer") ? "payer" : "NULL";
		const rows = db
			.prepare(
				`SELECT key, provider, model, run, agent, repo, pull_request AS pullRequest, month, input, output,
					cache_read AS cacheRead, cache_write AS cacheWrite, total_tokens AS totalTokens, cost, ${payer} AS payer
				FROM spend ORDER BY rowid`,
			)
			.all() as unknown as SpendRow[];
		const spend = rows
			.filter((row) => row.month === month)
			.map((row) => ({
				...row,
				key: IMPORT_PREFIX + row.key,
				run: IMPORT_PREFIX + row.run,
				pullRequest: row.pullRequest === null ? null : Number(row.pullRequest),
				cost: row.cost === null ? null : Number(row.cost),
			}));
		const runs = new Set(spend.map((row) => row.run));
		const reviews = (db.prepare("SELECT run, repo, level FROM reviews ORDER BY rowid").all() as unknown as ReviewRow[])
			.map((review) => ({ ...review, run: IMPORT_PREFIX + review.run }))
			.filter((review) => runs.has(review.run));
		return { spend, otherMonths: rows.length - spend.length, reviews };
	} finally {
		db.close();
	}
}

async function readSignIns(folder: string): Promise<DataFolder["signIns"]> {
	const signIns = join(folder, SIGN_INS_FOLDER);
	if (!existsSync(signIns)) return [];
	const names = (await readdir(signIns)).filter((name) => name.endsWith(SIGN_IN_SUFFIX)).sort();
	return Promise.all(
		names.map(async (name) => ({
			login: name.slice(0, -SIGN_IN_SUFFIX.length),
			sealed: JSON.parse(await readFile(join(signIns, name), "utf8")) as Sealed,
		})),
	);
}

/** The Runs of the Durable runtime in `state.sqlite`, and how many of them sleep or wait for an event. */
function readRuns(folder: string): Pick<DataFolder, "runs" | "sleeping"> {
	const file = join(folder, STATE_FILE);
	if (!existsSync(file)) return { runs: 0, sleeping: 0 };
	const db = new Database(file, { readonly: true });
	try {
		// A Run is a task of an Open Ship workflow; pi-durable keeps the kind as a JSON string.
		const row = db
			.prepare(
				`SELECT COUNT(*) AS runs, COALESCE(SUM(status NOT IN ('completing', 'terminal')), 0) AS sleeping
				FROM tasks WHERE kind LIKE '"openship.%'`,
			)
			.get() as { runs: number; sleeping: number };
		return { runs: Number(row.runs), sleeping: Number(row.sleeping) };
	} finally {
		db.close();
	}
}

async function readDataFolder(folder: string, month: string): Promise<DataFolder> {
	if (![SPEND_FILE, SIGN_INS_FOLDER, SUBSCRIPTION_FILE, STATE_FILE].some((name) => existsSync(join(folder, name)))) {
		throw new ImportError(
			`${folder} has no ${SPEND_FILE}, no ${SIGN_INS_FOLDER} folder, no ${SUBSCRIPTION_FILE} and no ${STATE_FILE}: it is not the data folder of a 0.3 Instance.`,
		);
	}
	const subscriptionFile = join(folder, SUBSCRIPTION_FILE);
	const subscriptionSignIns = existsSync(subscriptionFile) ? (JSON.parse(await readFile(subscriptionFile, "utf8")) as Sealed) : undefined;
	return { ...readSpend(folder, month), signIns: await readSignIns(folder), subscriptionSignIns, ...readRuns(folder) };
}

/** A sign-in key, and the variable that gives it. */
export interface SignInKey {
	readonly env: string;
	/** The key; undefined when the variable is not set. */
	readonly value: string | undefined;
}

/** The two sign-in keys of an import. They are the same key when the variable `OLD_SIGN_IN_KEY_ENV` is not set. */
export interface SignInKeys {
	/** The sign-in key of the 0.3 Instance: it opens the sealed files of the data folder. */
	readonly old: SignInKey;
	/** The sign-in key of the Instance that the import writes to: it seals the imported sign-ins. */
	readonly target: SignInKey;
}

/** The variable that gives the sign-in key of the 0.3 Instance, when it is not the sign-in key of the new Instance. */
export const OLD_SIGN_IN_KEY_ENV = "OPEN_SHIP_0_3_SIGN_IN_KEY";

/** The sign-in keys of an import into the Instance whose sign-in key is `target`, with the variables in `env`. */
export function signInKeys(env: Record<string, string | undefined>, target: SignInKey): SignInKeys {
	const old = env[OLD_SIGN_IN_KEY_ENV] || undefined;
	return { old: old === undefined ? target : { env: OLD_SIGN_IN_KEY_ENV, value: old }, target };
}

/**
 * Open each 0.3 sign-in with the 0.3 sign-in key, or the Member or the Model role could not pay with it. When the
 * Instance has another sign-in key, seal each sign-in again with that key. Give the sign-ins as the Instance keeps
 * them, and the providers of the Subscription sign-ins.
 */
async function sealForInstance(
	data: DataFolder,
	keys: SignInKeys,
): Promise<{ readonly data: DataFolder; readonly providers: readonly string[] }> {
	const { old, target } = keys;
	// The 0.3 key has a variable of its own, or it is the key of this Instance. The Operator never sets the variable of
	// this Instance to the 0.3 key: the Instance keeps its key.
	if (data.subscriptionSignIns !== undefined && target.value === undefined) {
		throw new ImportError(`The environment variable ${target.env} is not set. Set it to the sign-in key of this Instance, which seals ${SUBSCRIPTION_FILE}, then import again.`);
	}
	if (old.value === undefined) return { data, providers: [] };
	const fix =
		old === target
			? `If the 0.3 Instance had another sign-in key, set ${OLD_SIGN_IN_KEY_ENV} to the sign-in key of the 0.3 Instance, then import again.`
			: `Set ${old.env} to the sign-in key of the 0.3 Instance, then import again.`;
	const opener = new Sealer(old.value);
	const sealer = target.value === undefined || target.value === old.value ? undefined : new Sealer(target.value);
	const reseal = (value: unknown, sealed: Sealed) => (sealer === undefined ? Promise.resolve(sealed) : sealer.seal(value));
	let subscriptionSignIns = data.subscriptionSignIns;
	let providers: string[] = [];
	if (subscriptionSignIns !== undefined) {
		const value = await opener.open<Record<string, unknown>>(subscriptionSignIns).catch(() => {
			throw new ImportError(`The sign-in key in ${old.env} cannot open ${SUBSCRIPTION_FILE}. ${fix}`);
		});
		providers = Object.keys(value);
		subscriptionSignIns = await reseal(value, subscriptionSignIns);
	}
	const signIns: { login: string; sealed: Sealed }[] = [];
	for (const { login, sealed } of data.signIns) {
		const value = await opener.open(sealed).catch(() => {
			throw new ImportError(`The sign-in key in ${old.env} cannot open the Personal sign-in of ${login}. ${fix}`);
		});
		signIns.push({ login, sealed: await reseal(value, sealed) });
	}
	return { data: { ...data, signIns, subscriptionSignIns }, providers };
}

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

function monthName(month: string): string {
	return new Date(`${month}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

function usd(rows: readonly SpendRow[]): string {
	return `$${rows.reduce((total, row) => total + (row.cost ?? 0), 0).toFixed(2)}`;
}

export interface ImportOptions {
	/** The 0.3 data folder. */
	readonly folder: string;
	readonly instance: InstanceId;
	/** The sign-in key of the 0.3 Instance and the sign-in key of the Instance. */
	readonly keys: SignInKeys;
	/** The time that sets the current month. */
	readonly now: () => Date;
}

/**
 * `import-0.3 <folder>`: import the Personal sign-ins and the Spend of the current month (UTC) of a 0.3 data folder into
 * the Instance aggregate of `instance`, and say what it imported, what the Instance had already and what it does not import.
 */
export function importDataFolder(options: ImportOptions) {
	return Effect.gen(function* () {
		const month = monthOf(options.now());
		const { data, providers } = yield* Effect.tryPromise({
			try: async () => sealForInstance(await readDataFolder(options.folder, month), options.keys),
			catch: (error) => error,
		});
		const instances = yield* InstanceAggregate;
		const id = instanceAggregateId(options.instance);
		const state = ((yield* instances.get(id)) as InstanceState | undefined) ?? INITIAL_INSTANCE_STATE;

		const signInsOn = options.keys.target.value !== undefined;
		const newSignIns = signInsOn ? data.signIns.filter(({ login }) => state.signIns[login] === undefined) : [];
		const importedSignIns: string[] = [];
		const beforeSignIns = data.signIns.filter(({ login }) => state.signIns[login] !== undefined).map(({ login }) => login);
		for (const { login, sealed } of newSignIns) {
			// A Member who connects while the import runs keeps that sign-in.
			const written = yield* instances.send(new WriteSignIn({ instance: id, login, revision: 0, sealed })).pipe(
				Effect.as(true),
				Effect.catchTag("StaleSignIn", () => Effect.succeed(false)),
			);
			if (written) importedSignIns.push(login);
			else beforeSignIns.push(login);
		}
		// Each Spend entry goes where the Instance keeps the Spend of its conversation, as a Run of the Instance records it.
		const months = yield* SpendMonth;
		const stores = { instance: options.instance, instances, months };
		const read = new Map<string, SpendMonthState>();
		const readMonth = (m: string) =>
			Effect.suspend(() => {
				const kept = read.get(m);
				if (kept !== undefined) return Effect.succeed(kept);
				return months.get(spendMonthId(options.instance, m)).pipe(
					Effect.map((got) => (got as SpendMonthState | undefined) ?? INITIAL_SPEND_MONTH),
					Effect.tap((got) => Effect.sync(() => read.set(m, got))),
				);
			});
		let index = state;
		const newSpend: SpendRow[] = [];
		const beforeSpend: SpendRow[] = [];
		for (const row of data.spend) {
			const place = yield* recordSpendRow(stores, index, readMonth, row, { newOnly: true });
			index = place.index;
			(place.before ? beforeSpend : newSpend).push(row);
		}
		// A Review that an import of release 0.4.0 recorded in the Instance aggregate is not recorded again.
		const pullRequestOf = new Map(data.spend.map((row) => [row.run, row.pullRequest]));
		for (const review of data.reviews) {
			index = (yield* recordReviewRow(stores, index, { ...review, month }, pullRequestOf.get(review.run) ?? null)).index;
		}
		// Subscription sign-ins that the Instance has, from `open-ship login` or an earlier import, stay.
		let subscription: "none" | "imported" | "before" = "none";
		if (data.subscriptionSignIns !== undefined) {
			const revision = state.subscriptionSignIns?.revision ?? 0;
			const written =
				state.subscriptionSignIns?.sealed === undefined &&
				(yield* instances.send(new WriteSubscriptionSignIns({ instance: id, revision, sealed: data.subscriptionSignIns })).pipe(
					Effect.as(true),
					Effect.catchTag("StaleSignIn", () => Effect.succeed(false)),
				));
			subscription = written ? "imported" : "before";
		}

		const lines: string[] = [];
		if (importedSignIns.length === 0 && newSpend.length === 0 && subscription !== "imported") {
			lines.push(`Nothing to import: this Instance has each Personal sign-in and each Spend entry of ${options.folder} already.`);
		} else {
			lines.push(`Imported from ${options.folder} into the Instance ${options.instance}:`);
		}
		const names = (logins: readonly string[]) => (logins.length === 0 ? "" : ` (${[...logins].sort().join(", ")})`);
		if (!signInsOn && data.signIns.length > 0) {
			lines.push(`Personal sign-ins: ${plural(data.signIns.length, "sign-in")} not imported, because the Instance config turns Personal sign-ins off.`);
		} else {
			lines.push(`Personal sign-ins: ${importedSignIns.length} imported${names(importedSignIns)}.`);
			if (beforeSignIns.length > 0) lines.push(`Personal sign-ins: ${beforeSignIns.length} already on this Instance${names(beforeSignIns)}.`);
		}
		if (subscription === "imported") lines.push(`Subscription sign-ins: imported${names(providers)}.`);
		if (subscription === "before") lines.push("Subscription sign-ins: already on this Instance; the import keeps them.");
		const when = `Spend of ${monthName(month)} (UTC)`;
		lines.push(`${when}: ${plural(newSpend.length, "entry", "entries")} imported, ${usd(newSpend)}.`);
		if (beforeSpend.length > 0) lines.push(`${when}: ${plural(beforeSpend.length, "entry", "entries")} already on this Instance, ${usd(beforeSpend)}.`);
		if (data.otherMonths > 0) lines.push(`Spend of other months: ${plural(data.otherMonths, "entry", "entries")} not imported.`);
		lines.push(
			`Not imported: the history of ${plural(data.runs, "Run")} (${data.sleeping} of them sleeping or waiting for an event), the Findings records and the other Durable records. Open pull requests get a new Review at their next push or Command.`,
		);
		return { code: 0, stdout: `${lines.join("\n")}\n`, stderr: "" } as CommandOutput;
	}).pipe(
		Effect.catch((error) =>
			Effect.succeed<CommandOutput>({
				code: 1,
				stdout: "",
				stderr:
					error instanceof ImportError
						? `${error.message} Nothing was imported.\n`
						: `The import stopped: ${String(error)}. Run it again: it imports only what this Instance does not have yet.\n`,
			}),
		),
	);
}

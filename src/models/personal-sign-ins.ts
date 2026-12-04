// Personal sign-ins: the Subscription sign-in that one Member connects for themselves on the dashboard. Each Member
// has one sealed sign-in, encrypted with the sign-in key, with its provider, the time of connection and its state. A
// refresh for one Member therefore never waits for, or damages, the sign-in of another.
//
// The old runtime keeps each sign-in in one file under `<data_dir>/personal-sign-ins/`, named by the lower-case GitHub
// login, in the format and with the lock of the sign-in store. The Instance program keeps it in the Instance aggregate,
// where each write names the revision that it read, so two nodes that refresh at the same time do not lose a write.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { type Sealed, SealedFile, Sealer } from "./sign-in-store.ts";

export type PersonalSignInState = "working" | "needs-reconnect";

/** A Personal sign-in, without its Credential. */
export interface PersonalSignInInfo {
	/** The pi-ai provider ID, such as `openai-codex`. */
	readonly provider: string;
	/** When the Member connected it, in epoch milliseconds on the Instance clock. */
	readonly connectedAt: number;
	readonly state: PersonalSignInState;
}

interface Contents extends PersonalSignInInfo {
	readonly credential: Credential;
}

const SUFFIX = ".enc";

/** The sign-in of one Member, where it is kept. Its writes go one at a time. */
interface SignInCell {
	read(): Promise<Contents | undefined>;
	/** Write `change(current)` alone; `undefined` keeps the sign-in as it is. Returns the sign-in that is kept then. */
	update(change: (current: Contents | undefined) => Promise<Contents | undefined>): Promise<Contents | undefined>;
	remove(): Promise<void>;
}

/** Where the Personal sign-ins are kept: one cell for each Member. */
interface SignInCells {
	/** The lower-case logins of the Members who have a sign-in. */
	logins(): Promise<string[]>;
	cell(login: string): Promise<SignInCell>;
}

/** The Personal sign-ins of the Members, wherever they are kept. */
export class PersonalSignInStore {
	readonly #cells: SignInCells;

	constructor(cells: SignInCells) {
		this.#cells = cells;
	}

	/** The Personal sign-in of a Member; `undefined` when the Member has none. */
	async read(login: string): Promise<PersonalSignInInfo | undefined> {
		const contents = await (await this.#cell(login)).read();
		return contents && { provider: contents.provider, connectedAt: contents.connectedAt, state: contents.state };
	}

	/** The lower-case logins of the Members who have a sign-in. */
	logins(): Promise<string[]> {
		return this.#cells.logins();
	}

	/** Delete the Personal sign-in of a Member, under the lock of its file. `false`: the Member has no file. */
	async remove(login: string): Promise<boolean> {
		if (!(await this.logins()).includes(login.toLowerCase())) return false;
		await (await this.#cell(login)).remove();
		return true;
	}
	/**
	 * The credential store of a Member's model calls, keyed by the provider ID of the sign-in. A refresh keeps the
	 * provider, the time of connection and the state. It writes no new sign-in: only `connectStore` does.
	 */
	store(login: string): CredentialStore {
		const file = () => this.#cell(login);
		return {
			async read(providerId) {
				const contents = await (await file()).read();
				return contents?.provider === providerId ? contents.credential : undefined;
			},
			async list(): Promise<readonly CredentialInfo[]> {
				const contents = await (await file()).read();
				return contents ? [{ providerId: contents.provider, type: contents.credential.type }] : [];
			},
			async modify(providerId, fn) {
				let rejection: unknown;
				const contents = await (await file()).update(async (current) => {
					if (current?.provider !== providerId) {
						await fn(undefined);
						return undefined;
					}
					try {
						const credential = await fn(current.credential);
						return credential && { ...current, credential };
					} catch (error) {
						// The provider refused the refresh token: only a new connection helps.
						if (!isRejection(error)) throw error;
						rejection = error;
						return { ...current, state: "needs-reconnect" };
					}
				});
				if (rejection !== undefined) throw rejection;
				return contents?.provider === providerId ? contents.credential : undefined;
			},
			async delete(providerId) {
				const sealed = await file();
				if ((await sealed.read())?.provider === providerId) await sealed.remove();
			},
		};
	}

	/**
	 * The credential store that a connect flow writes to: the sign-in that the flow gives replaces the Member's earlier
	 * Personal sign-in, of any provider, with the state `working` and the time `now()`. After `signal` aborts (the
	 * Member cancelled the flow or disconnected), the flow writes nothing.
	 */
	connectStore(login: string, now: () => number, signal?: AbortSignal): CredentialStore {
		const file = () => this.#cell(login);
		return {
			read: async () => undefined,
			list: async () => [],
			async modify(providerId, fn) {
				let credential: Credential | undefined;
				await (await file()).update(async () => {
					credential = await fn(undefined);
					if (signal?.aborted) credential = undefined;
					return credential && { provider: providerId, connectedAt: now(), state: "working", credential };
				});
				return credential;
			},
			delete: async () => undefined,
		};
	}

	#cell(login: string): Promise<SignInCell> {
		const name = login.toLowerCase();
		// A GitHub login has letters, digits and hyphens; anything else would let a name leave the folder.
		if (!/^[a-z0-9][\w-]*$/.test(name)) return Promise.reject(new Error(`Not a GitHub login: ${login}`));
		return this.#cells.cell(name);
	}
}

/** The Personal sign-ins in files of the data folder, as the old runtime keeps them. */
export class PersonalSignInFiles extends PersonalSignInStore {
	readonly folder: string;

	constructor(folder: string, secret: string) {
		/** One `SealedFile` for each Member, so the work on one file in this process goes one at a time. */
		const files = new Map<string, Promise<SealedFile<Contents>>>();
		super({
			async logins() {
				const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return [] as string[];
					throw error;
				});
				return names.filter((n) => n.endsWith(SUFFIX)).map((n) => n.slice(0, -SUFFIX.length));
			},
			cell(name) {
				let file = files.get(name);
				if (!file) {
					file = SealedFile.open<Contents>(join(folder, `${name}${SUFFIX}`), secret);
					file.catch(() => files.delete(name));
					files.set(name, file);
				}
				return file;
			},
		});
		this.folder = folder;
	}
}

/** One sealed Personal sign-in as a record keeps it, with the number of writes before it. */
export interface SignInRecord {
	/** 0 when the Member has no sign-in and never had one. */
	readonly revision: number;
	/** `undefined`: the Member has no sign-in. */
	readonly sealed: Sealed | undefined;
}

/** A place that keeps one sealed sign-in for each Member, such as the Instance aggregate. */
export interface SignInRecords {
	logins(): Promise<string[]>;
	read(login: string): Promise<SignInRecord>;
	/**
	 * Keep `sealed` (`undefined`: delete the sign-in) when the record is still at `revision`. `false`: another write
	 * came first, and nothing changed.
	 */
	write(login: string, revision: number, sealed: Sealed | undefined): Promise<boolean>;
}

/** How many times a write that another write came before is tried again. */
const RECORD_WRITE_ATTEMPTS = 10;

/**
 * The Personal sign-ins in records, sealed with the sign-in key. A write that another node wrote before reads the record
 * again and runs its change again, so a refresh sees the token of the refresh before it.
 */
export class PersonalSignInRecords extends PersonalSignInStore {
	constructor(records: SignInRecords, secret: string) {
		const sealer = new Sealer(secret);
		const open = async (record: SignInRecord) => (record.sealed === undefined ? undefined : sealer.open<Contents>(record.sealed));
		const chains = new Map<string, Promise<unknown>>();
		/** Run `work` after the earlier work on the same Member in this process. */
		const exclusive = <R>(name: string, work: () => Promise<R>): Promise<R> => {
			const run = (chains.get(name) ?? Promise.resolve()).then(work);
			chains.set(name, run.catch(() => undefined));
			return run;
		};
		/** Write what `change` gives for the record as it is now, until no other write comes first. */
		const write = (name: string, change: (current: Contents | undefined) => Promise<Contents | null | undefined>) =>
			exclusive(name, async () => {
				for (let attempt = 1; ; attempt++) {
					const record = await records.read(name);
					const current = await open(record);
					const next = await change(current);
					// `undefined`: keep the record as it is; `null`: delete the sign-in.
					if (next === undefined || (next === null && record.sealed === undefined)) return current;
					if (await records.write(name, record.revision, next === null ? undefined : await sealer.seal(next))) return next ?? undefined;
					if (attempt >= RECORD_WRITE_ATTEMPTS) throw new Error(`The Personal sign-in of ${name} changed ${attempt} times during one write`);
				}
			});
		super({
			logins: () => records.logins(),
			cell: async (name) => ({
				read: async () => open(await records.read(name)),
				update: (change) => write(name, change),
				remove: async () => void (await write(name, async () => null)),
			}),
		});
	}
}
/**
 * The provider's answer when it rejects a refresh token: the OAuth error code of an invalid, revoked or reused token,
 * or HTTP 401 from its token endpoint. A bare HTTP 400 or 403, a timeout or a network error is no rejection: the next
 * model call tries again.
 */
const REJECTION = /invalid_grant|refresh_token_reused|invalid_token|unauthorized_client|\b401\b/i;

function isRejection(error: unknown): boolean {
	for (let e = error, depth = 0; e instanceof Error && depth < 4; e = e.cause, depth++) {
		if (REJECTION.test(e.message)) return true;
	}
	return false;
}

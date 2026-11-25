// Personal sign-ins: the Subscription sign-in that one Member connects for themselves on the dashboard. Each Member
// has one file under `<data_dir>/personal-sign-ins/`, named by the lower-case GitHub login, in the format and with
// the lock of the sign-in store. The file holds one sign-in, with its provider, the time of connection and its state.
// A refresh for one Member therefore never waits for, or damages, the sign-in of another.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { SealedFile } from "./sign-in-store.ts";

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

export class PersonalSignInFiles {
	readonly folder: string;
	readonly #secret: string;
	/** One `SealedFile` for each Member, so the work on one file in this process goes one at a time. */
	readonly #files = new Map<string, Promise<SealedFile<Contents>>>();

	constructor(folder: string, secret: string) {
		this.folder = folder;
		this.#secret = secret;
	}

	/** The Personal sign-in of a Member; `undefined` when the Member has none. */
	async read(login: string): Promise<PersonalSignInInfo | undefined> {
		const contents = await (await this.#file(login)).read();
		return contents && { provider: contents.provider, connectedAt: contents.connectedAt, state: contents.state };
	}

	/** The lower-case logins of the Members who have a file. */
	async logins(): Promise<string[]> {
		const names = await readdir(this.folder).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [] as string[];
			throw error;
		});
		return names.filter((n) => n.endsWith(SUFFIX)).map((n) => n.slice(0, -SUFFIX.length));
	}

	/** Delete the Personal sign-in of a Member, under the lock of its file. `false`: the Member has no file. */
	async remove(login: string): Promise<boolean> {
		if (!(await this.logins()).includes(login.toLowerCase())) return false;
		await (await this.#file(login)).remove();
		return true;
	}

	/**
	 * The credential store of a Member's model calls, keyed by the provider ID of the sign-in. A refresh keeps the
	 * provider, the time of connection and the state. It writes no new sign-in: only `connectStore` does.
	 */
	store(login: string): CredentialStore {
		const file = () => this.#file(login);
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
		const file = () => this.#file(login);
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

	#file(login: string): Promise<SealedFile<Contents>> {
		const name = login.toLowerCase();
		// A GitHub login has letters, digits and hyphens; anything else would let a name leave the folder.
		if (!/^[a-z0-9][\w-]*$/.test(name)) return Promise.reject(new Error(`Not a GitHub login: ${login}`));
		let file = this.#files.get(name);
		if (!file) {
			file = SealedFile.open<Contents>(join(this.folder, `${name}${SUFFIX}`), this.#secret);
			file.catch(() => this.#files.delete(name));
			this.#files.set(name, file);
		}
		return file;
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

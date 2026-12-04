// The sign-in store keeps the Subscription sign-ins sealed with AES-256-GCM, in one file on the data volume or in one
// record of the Instance aggregate. The key comes from an environment variable that the Instance config names. It
// implements pi-ai's CredentialStore, so pi-ai refreshes an expired token inside `modify`, with no other write between.
//
// In a file, the lock is two layers: a promise chain in this process, and a lock file for other processes (a `login`
// run next to a serving Instance). Each write goes to a temporary file that then replaces the store, so a crash never
// leaves a half-written store. `SealedFile` is that file format and lock for any JSON value; Personal sign-ins use it
// too. In a record (`SealedRecord`), each write names the revision that it read, and a write that another node made
// first makes the writer read the record and run its change again.
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

/** The store file cannot be read with the key, or it is damaged. */
export class SignInStoreError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SignInStoreError";
	}
}

/** A JSON value encrypted with AES-256-GCM, with a key that scrypt derives from the secret and the salt. */
export interface Sealed {
	readonly version: 1;
	readonly salt: string;
	readonly iv: string;
	readonly tag: string;
	readonly data: string;
}

type Contents = Record<string, Credential>;

const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 120_000;

/** Seals and opens JSON values with one secret. It derives the key of each salt once. */
export class Sealer {
	readonly #secret: string;
	readonly #keys = new Map<string, Promise<Buffer>>();

	constructor(secret: string) {
		this.#secret = secret;
	}

	/** Encrypt `value`. A caller that writes the same value again can pass the salt of the earlier seal. */
	async seal(value: unknown, salt = randomBytes(16).toString("base64")): Promise<Sealed> {
		const key = await this.#key(salt);
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
		return { version: 1, salt, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
	}

	/** Decrypt a sealed value. Throws when the secret is wrong or the value is damaged. */
	async open<T>(sealed: Sealed): Promise<T> {
		const key = await this.#key(sealed.salt);
		const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
		decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
		const plain = Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]);
		return JSON.parse(plain.toString("utf8")) as T;
	}

	/** The AES key for a salt, derived once with scrypt. */
	#key(salt: string): Promise<Buffer> {
		let key = this.#keys.get(salt);
		if (!key) {
			key = new Promise<Buffer>((resolve, reject) =>
				scrypt(this.#secret, Buffer.from(salt, "base64"), 32, (error, derived) => (error ? reject(error) : resolve(derived))),
			);
			this.#keys.set(salt, key);
		}
		return key;
	}
}

/** One JSON value in one encrypted file, read and written under the lock. */
export class SealedFile<T> implements SealedValue<T> {
	readonly file: string;
	readonly #sealer: Sealer;
	#chain: Promise<unknown> = Promise.resolve();

	private constructor(file: string, secret: string) {
		this.file = file;
		this.#sealer = new Sealer(secret);
	}

	/** Where the value is kept, for messages: the file path. */
	get where(): string {
		return this.file;
	}

	/** Open the file. Throws `SignInStoreError` when the file exists and the key cannot decrypt it. */
	static async open<T>(file: string, secret: string): Promise<SealedFile<T>> {
		const sealed = new SealedFile<T>(file, secret);
		await sealed.#load();
		return sealed;
	}

	/** The value; `undefined` when the file does not exist. Each read goes to the disk. */
	async read(): Promise<T | undefined> {
		return (await this.#load()).value;
	}

	/**
	 * Write `change(current)` alone, under the lock. When `change` returns `undefined`, the file stays as it is.
	 * Returns the value that the file then holds.
	 */
	update(change: (current: T | undefined) => Promise<T | undefined>): Promise<T | undefined> {
		return this.#exclusive(async () => {
			const { value, salt } = await this.#load();
			const next = await change(value);
			if (next === undefined) return value;
			await this.#save(next, salt);
			return next;
		});
	}

	/** Delete the file, under the lock. */
	remove(): Promise<void> {
		return this.#exclusive(() => rm(this.file, { force: true }));
	}

	/** Run `work` alone: after earlier work in this process, and while holding the lock file. */
	#exclusive<R>(work: () => Promise<R>): Promise<R> {
		const run = this.#chain.then(async () => {
			const release = await this.#lockFile();
			try {
				return await work();
			} finally {
				await release();
			}
		});
		this.#chain = run.catch(() => undefined);
		return run;
	}

	async #lockFile(): Promise<() => Promise<void>> {
		const lock = `${this.file}.lock`;
		await mkdir(dirname(lock), { recursive: true });
		const deadline = Date.now() + LOCK_WAIT_MS;
		for (;;) {
			try {
				const handle = await open(lock, "wx");
				await handle.close();
				return () => rm(lock, { force: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
			if (age > LOCK_STALE_MS) {
				await rm(lock, { force: true });
				continue;
			}
			if (Date.now() > deadline) throw new SignInStoreError(`timed out waiting for the lock file ${lock}`);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	async #load(): Promise<{ value: T | undefined; salt: string | undefined }> {
		let text: string;
		try {
			text = await readFile(this.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { value: undefined, salt: undefined };
			throw error;
		}
		try {
			const sealed = JSON.parse(text) as Sealed;
			return { value: await this.#sealer.open<T>(sealed), salt: sealed.salt };
		} catch (error) {
			throw new SignInStoreError(`cannot decrypt ${this.file}: the key is wrong or the file is damaged`, { cause: error });
		}
	}

	async #save(value: T, salt?: string): Promise<void> {
		const sealed = await this.#sealer.seal(value, salt);
		await mkdir(dirname(this.file), { recursive: true });
		const temporary = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		await writeFile(temporary, JSON.stringify(sealed), { mode: 0o600 });
		await rename(temporary, this.file);
	}
}

/** One sealed JSON value, wherever it is kept: `SealedFile` or `SealedRecord`. */
export interface SealedValue<T> {
	/** Where the value is kept, for messages: a file path, or a name such as "the Instance aggregate". */
	readonly where: string;
	read(): Promise<T | undefined>;
	update(change: (current: T | undefined) => Promise<T | undefined>): Promise<T | undefined>;
}

/** A record that holds one sealed value, with the number of writes that it had. */
export interface SealedCell {
	read(): Promise<{ readonly revision: number; readonly sealed?: Sealed }>;
	/** Write `sealed` (none: delete the value) if no other write came after `revision`. `false`: another write came first. */
	write(revision: number, sealed: Sealed | undefined): Promise<boolean>;
}

/** How many times a write that another write came before is tried again. */
const RECORD_WRITE_ATTEMPTS = 10;

/** One JSON value sealed in a record. A write that another process made first makes `update` read and change it again. */
export class SealedRecord<T> implements SealedValue<T> {
	readonly where: string;
	readonly #cell: SealedCell;
	readonly #sealer: Sealer;
	#chain: Promise<unknown> = Promise.resolve();

	/** `where`: the name of the record in messages, such as "the Instance aggregate". */
	constructor(cell: SealedCell, secret: string, where: string) {
		this.where = where;
		this.#cell = cell;
		this.#sealer = new Sealer(secret);
	}

	async read(): Promise<T | undefined> {
		return this.#open(await this.#cell.read());
	}

	update(change: (current: T | undefined) => Promise<T | undefined>): Promise<T | undefined> {
		return this.#write(change);
	}

	/** Delete the value. A record that holds no value stays as it is. */
	async remove(): Promise<void> {
		await this.#write(async () => null);
	}

	/**
	 * Write what `change` gives for the value as it is now, after the earlier writes of this process. `undefined` keeps
	 * the value, and `null` deletes it. When another process wrote first, read and change the value again.
	 */
	#write(change: (current: T | undefined) => Promise<T | null | undefined>): Promise<T | undefined> {
		const run = this.#chain.then(async () => {
			for (let attempt = 1; ; attempt++) {
				const record = await this.#cell.read();
				const current = await this.#open(record);
				const next = await change(current);
				if (next === undefined || (next === null && record.sealed === undefined)) return current;
				// The salt of the value before keeps the derived key, so a refresh costs no new scrypt run.
				const sealed = next === null ? undefined : await this.#sealer.seal(next, record.sealed?.salt);
				if (await this.#cell.write(record.revision, sealed)) return next ?? undefined;
				if (attempt >= RECORD_WRITE_ATTEMPTS) throw new SignInStoreError(`${this.where} changed ${attempt} times during one write`);
			}
		});
		this.#chain = run.catch(() => undefined);
		return run;
	}

	async #open(record: { readonly sealed?: Sealed }): Promise<T | undefined> {
		if (record.sealed === undefined) return undefined;
		try {
			return await this.#sealer.open<T>(record.sealed);
		} catch (error) {
			throw new SignInStoreError(`cannot decrypt ${this.where}: the key is wrong or the record is damaged`, { cause: error });
		}
	}
}

/** The Subscription sign-ins of the Instance, by provider ID. */
export class SignInStore implements CredentialStore {
	/** Where the sign-ins are kept, for messages. */
	readonly where: string;
	readonly #sealed: SealedValue<Contents>;

	constructor(sealed: SealedValue<Contents>) {
		this.where = sealed.where;
		this.#sealed = sealed;
	}

	/** Open the store in a file. Throws `SignInStoreError` when the file exists and the key cannot decrypt it. */
	static async open(file: string, secret: string): Promise<SignInStore> {
		return new SignInStore(await SealedFile.open<Contents>(file, secret));
	}

	async read(providerId: string): Promise<Credential | undefined> {
		return (await this.#sealed.read())?.[providerId];
	}

	async list(): Promise<readonly CredentialInfo[]> {
		const contents = (await this.#sealed.read()) ?? {};
		return Object.entries(contents).map(([providerId, credential]) => ({ providerId, type: credential.type }));
	}

	async modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
	): Promise<Credential | undefined> {
		const contents = await this.#sealed.update(async (current = {}) => {
			const next = await fn(current[providerId]);
			return next === undefined ? undefined : { ...current, [providerId]: next };
		});
		return contents?.[providerId];
	}

	async delete(providerId: string): Promise<void> {
		await this.#sealed.update(async (current) => {
			if (current === undefined || !(providerId in current)) return undefined;
			const { [providerId]: _, ...rest } = current;
			return rest;
		});
	}
}

// The sign-in store keeps Subscription sign-ins in one file on the data volume, encrypted with AES-256-GCM. The key
// comes from an environment variable that the Instance config names. It implements pi-ai's CredentialStore, so pi-ai
// refreshes an expired token inside `modify`, under the store's lock.
//
// The lock is two layers: a promise chain in this process, and a lock file for other processes (a `login` run next
// to a serving Instance). Each write goes to a temporary file that then replaces the store, so a crash never leaves a
// half-written store.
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

interface SealedFile {
	readonly version: 1;
	readonly salt: string;
	readonly iv: string;
	readonly tag: string;
	readonly data: string;
}

type Contents = Record<string, Credential>;

const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 120_000;

export class SignInStore implements CredentialStore {
	readonly file: string;
	readonly #secret: string;
	readonly #keys = new Map<string, Promise<Buffer>>();
	#chain: Promise<unknown> = Promise.resolve();

	private constructor(file: string, secret: string) {
		this.file = file;
		this.#secret = secret;
	}

	/** Open the store. Throws `SignInStoreError` when the file exists and the key cannot decrypt it. */
	static async open(file: string, secret: string): Promise<SignInStore> {
		const store = new SignInStore(file, secret);
		await store.#load();
		return store;
	}

	async read(providerId: string): Promise<Credential | undefined> {
		return (await this.#load()).contents[providerId];
	}

	async list(): Promise<readonly CredentialInfo[]> {
		const { contents } = await this.#load();
		return Object.entries(contents).map(([providerId, credential]) => ({ providerId, type: credential.type }));
	}

	modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
	): Promise<Credential | undefined> {
		return this.#exclusive(async () => {
			const { contents, salt } = await this.#load();
			const next = await fn(contents[providerId]);
			if (next === undefined) return contents[providerId];
			await this.#save({ ...contents, [providerId]: next }, salt);
			return next;
		});
	}

	delete(providerId: string): Promise<void> {
		return this.#exclusive(async () => {
			const { contents, salt } = await this.#load();
			if (!(providerId in contents)) return;
			const { [providerId]: _, ...rest } = contents;
			await this.#save(rest, salt);
		});
	}

	/** Run `work` alone: after earlier work in this process, and while holding the lock file. */
	#exclusive<T>(work: () => Promise<T>): Promise<T> {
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

	async #load(): Promise<{ contents: Contents; salt: string | undefined }> {
		let text: string;
		try {
			text = await readFile(this.file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { contents: {}, salt: undefined };
			throw error;
		}
		try {
			const sealed = JSON.parse(text) as SealedFile;
			const key = await this.#key(sealed.salt);
			const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
			decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
			const plain = Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]);
			return { contents: JSON.parse(plain.toString("utf8")) as Contents, salt: sealed.salt };
		} catch (error) {
			throw new SignInStoreError(`cannot decrypt ${this.file}: the key is wrong or the file is damaged`, { cause: error });
		}
	}

	async #save(contents: Contents, salt = randomBytes(16).toString("base64")): Promise<void> {
		const key = await this.#key(salt);
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		const data = Buffer.concat([cipher.update(JSON.stringify(contents), "utf8"), cipher.final()]);
		const sealed: SealedFile = {
			version: 1,
			salt,
			iv: iv.toString("base64"),
			tag: cipher.getAuthTag().toString("base64"),
			data: data.toString("base64"),
		};
		await mkdir(dirname(this.file), { recursive: true });
		const temporary = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		await writeFile(temporary, JSON.stringify(sealed), { mode: 0o600 });
		await rename(temporary, this.file);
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

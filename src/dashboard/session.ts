// Dashboard sessions: a signed cookie that names the GitHub login. The server keeps no session state; the signing key
// lives on the data volume, so a session outlives an Instance restart.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const SESSION_COOKIE = "open_ship_session";
export const STATE_COOKIE = "open_ship_oauth_state";
/** How long a sign-in lasts. Membership of the organization is checked again at the next sign-in. */
export const SESSION_SECONDS = 12 * 60 * 60;

export interface SessionUser {
	readonly login: string;
}

export class SessionKeys {
	readonly #key: Buffer;

	private constructor(key: Buffer) {
		this.#key = key;
	}

	/** Read the signing key from the data folder, or create it on first start. */
	static async open(dataDir: string): Promise<SessionKeys> {
		const folder = join(dataDir, "dashboard");
		const file = join(folder, "session-key");
		try {
			return new SessionKeys(Buffer.from((await readFile(file, "utf8")).trim(), "hex"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await mkdir(folder, { recursive: true, mode: 0o700 });
		const key = randomBytes(32);
		await writeFile(file, key.toString("hex"), { mode: 0o600, flag: "wx" }).catch(async (error) => {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		});
		return new SessionKeys(Buffer.from((await readFile(file, "utf8")).trim(), "hex"));
	}

	/** The cookie value for a signed-in user. */
	issue(user: SessionUser, now = Date.now()): string {
		const payload = Buffer.from(JSON.stringify({ login: user.login, exp: now + SESSION_SECONDS * 1000 })).toString("base64url");
		return `${payload}.${this.#sign(payload)}`;
	}

	/** The user of a cookie value; `undefined` when it is missing, forged or expired. */
	read(value: string | undefined, now = Date.now()): SessionUser | undefined {
		if (!value) return undefined;
		const [payload = "", signature = ""] = value.split(".");
		const expected = Buffer.from(this.#sign(payload));
		const given = Buffer.from(signature);
		if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
		try {
			const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { login?: unknown; exp?: unknown };
			if (typeof data.login !== "string" || typeof data.exp !== "number" || data.exp < now) return undefined;
			return { login: data.login };
		} catch {
			return undefined;
		}
	}

	/** The CSRF token of a session: valid only together with the session cookie value that it was made for. */
	csrf(session: string): string {
		return this.#sign(`csrf:${session}`);
	}

	/** Whether `token` is the CSRF token of the session cookie value `session`. */
	checkCsrf(session: string | undefined, token: string | null | undefined): boolean {
		if (!session || !token) return false;
		const expected = Buffer.from(this.csrf(session));
		const given = Buffer.from(token);
		return expected.length === given.length && timingSafeEqual(expected, given);
	}

	#sign(payload: string): string {
		return createHmac("sha256", this.#key).update(payload).digest("base64url");
	}
}

/** The cookies of a request, by name. */
export function readCookies(header: string | undefined): Map<string, string> {
	const cookies = new Map<string, string>();
	for (const part of (header ?? "").split(";")) {
		const eq = part.indexOf("=");
		if (eq > 0) cookies.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
	}
	return cookies;
}

export function cookie(name: string, value: string, options: { maxAge: number; secure: boolean }): string {
	return [`${name}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${options.maxAge}`, ...(options.secure ? ["Secure"] : [])].join("; ");
}

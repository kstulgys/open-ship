// Dashboard sessions: a signed cookie that names the GitHub login. The server keeps no session state; the signing key
// lives in the Instance aggregate, so a session outlives an Instance restart and works on each node.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "open_ship_session";
export const STATE_COOKIE = "open_ship_oauth_state";
/** How long a sign-in lasts. Membership of the organization is checked again at the next sign-in. */
export const SESSION_SECONDS = 12 * 60 * 60;

export interface SessionUser {
	readonly login: string;
}

/** A new random signing key, in hex. */
export function newSessionKey(): string {
	return randomBytes(32).toString("hex");
}

export class SessionKeys {
	readonly #key: Buffer;

	private constructor(key: Buffer) {
		this.#key = key;
	}

	/** The keys of a signing key in hex, as `newSessionKey` makes it. */
	static fromHex(key: string): SessionKeys {
		return new SessionKeys(Buffer.from(key, "hex"));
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

// Trusted proxy sign-in: a proxy in front of the Instance checks who the person is and names their GitHub login in a
// signed header. The dashboard trusts a header only when its HMAC matches the proxy secret and its time is recent.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { SessionKeys, SessionUser } from "./session.ts";

/** The request header that carries the login: `<login>:<Unix time in seconds>:<HMAC-SHA256 of "<login>:<time>", hex>`. */
export const PROXY_SIGN_IN_HEADER = "x-open-ship-sign-in";

/** How far, in seconds, the time in the header can be from the Instance clock. */
export const PROXY_SIGN_IN_WINDOW_SECONDS = 60;

/** A GitHub login, the Unix time in seconds and the hex signature. */
const HEADER = /^([A-Za-z0-9][A-Za-z0-9-]{0,38}):(\d{1,12}):([0-9a-f]{64})$/;

/**
 * The user that a sign-in header names; `undefined` when the header is missing, badly formed, signed with another
 * secret, or older or newer than the window. `now`: the Instance clock in milliseconds.
 */
export function readProxySignIn(header: string | string[] | undefined, secret: string, now: number): SessionUser | undefined {
	if (typeof header !== "string") return undefined;
	const match = HEADER.exec(header.trim());
	if (!match) return undefined;
	const [, login = "", time = "", signature = ""] = match;
	if (Math.abs(now / 1000 - Number(time)) > PROXY_SIGN_IN_WINDOW_SECONDS) return undefined;
	const expected = createHmac("sha256", secret).update(`${login}:${time}`).digest();
	if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return undefined;
	return { login };
}

/**
 * How long, in seconds, a CSRF token of proxy sign-in stays valid. Proxy sign-in has no session cookie to bind the token
 * to, so the token carries the time it was made, and a leaked token stops working after this time.
 */
export const PROXY_CSRF_SECONDS = 60 * 60;

/** The CSRF token of a login with proxy sign-in: `<Unix time in seconds>.<signature of the login and that time>`. */
export function proxyCsrfToken(keys: SessionKeys, login: string, now: number): string {
	const issued = Math.floor(now / 1000);
	return `${issued}.${keys.csrf(proxyCsrfSubject(login, issued))}`;
}

/** Whether `token` is a CSRF token of `login` that is not older than `PROXY_CSRF_SECONDS`. */
export function checkProxyCsrf(keys: SessionKeys, login: string, token: string | null | undefined, now: number): boolean {
	const match = /^(\d{1,12})\.(.+)$/.exec(token ?? "");
	if (!match) return false;
	const issued = Number(match[1]);
	const age = now / 1000 - issued;
	if (age < -PROXY_SIGN_IN_WINDOW_SECONDS || age > PROXY_CSRF_SECONDS) return false;
	return keys.checkCsrf(proxyCsrfSubject(login, issued), match[2]);
}

function proxyCsrfSubject(login: string, issued: number): string {
	return `proxy:${login.toLowerCase()}:${issued}`;
}

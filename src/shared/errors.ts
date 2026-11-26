// What a failed call to another service says. The GitHub client throws errors with an HTTP `status`; Node network
// failures carry a `code`.

const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);

/** True for an error that can pass on a second try: a server error (5xx), a rate limit (429) or a network failure. */
export function isTransientError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { status, code } = error as { status?: unknown; code?: unknown };
	if (typeof status === "number") return status >= 500 || status === 429;
	return typeof code === "string" && NETWORK_CODES.has(code);
}

/** A short form of an error for a Check title: the HTTP status, when there is one, and the first line of the message. */
export function errorText(error: unknown): string {
	const message = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.trim();
	const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
	const text = typeof status === "number" && !message.startsWith(String(status)) ? `${status} ${message}` : message;
	return text.length > 100 ? `${text.slice(0, 99)}…` : text;
}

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

/**
 * A short form of an error for a Check title or a comment: the HTTP status, when there is one, and the first line of
 * the message, with no secret in it.
 */
export function errorText(error: unknown): string {
	const message = withoutSecrets((error instanceof Error ? error.message : String(error)).split("\n")[0]!.trim());
	const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
	const text = typeof status === "number" && !message.startsWith(String(status)) ? `${status} ${message}` : message;
	return text.length > 100 ? `${text.slice(0, 99)}…` : text;
}

/** `text` with each value that looks like a key, a token or a password replaced by `[redacted]`. */
export function withoutSecrets(text: string): string {
	return (
		text
			// An Authorization header value.
			.replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, "$1 [redacted]")
			// A value after a name such as api_key, token or password.
			.replace(
				/\b((?:x-)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi,
				"$1[redacted]",
			)
			// Keys with a known prefix: sk-…, sk-ant-…, GitHub, Slack, Google and AWS keys.
			.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
			.replace(/\b(?:gh[pousr]_|github_pat_|xox[abprs]-|AIza|AKIA)[A-Za-z0-9_-]{8,}/g, "[redacted]")
			// Any other long run of letters and digits, such as a key with no known prefix.
			.replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}/g, "[redacted]")
	);
}

/**
 * The Instance cannot get access to the Forge: the GitHub token broker refused a token or did not answer. Each Forge
 * call fails the same way until the broker answers again, so a Run stops at once, with no retry and no Check update,
 * and the next event starts the work again. `detail` is the broker's answer, such as `401 Unknown Instance token`.
 */
export class ForgeAccessError extends Error {
	readonly detail: string;
	constructor(message: string, detail: string) {
		super(`${message}: ${detail}`);
		this.detail = detail;
	}
}

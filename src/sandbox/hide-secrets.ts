/** A value shorter than this stays: it is too short to be a secret, and hiding it would hide common words. */
const MIN_SECRET_CHARS = 4;

/**
 * The text with each value in `values` and its base64 form replaced by `***`. Use it on each Sandbox output that
 * people see, for example the end of the output of a setup script that the Steward posts. The base64 form has no
 * `=` padding, so the padded and the unpadded form both match. A longer value is replaced before a value that it
 * contains, so no part of it stays.
 */
export function hideSecrets(text: string, values: Iterable<string>): string {
	const forms = new Set<string>();
	for (const value of values) {
		if (value.length < MIN_SECRET_CHARS) continue;
		forms.add(value);
		forms.add(Buffer.from(value, "utf8").toString("base64").replace(/=+$/, ""));
	}
	if (forms.size === 0) return text;
	const pattern = [...forms]
		.sort((a, b) => b.length - a.length)
		.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("|");
	return text.replace(new RegExp(pattern, "g"), "***");
}

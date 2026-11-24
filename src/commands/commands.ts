// The Command parser reads the first line of a top-level pull request comment. A Command starts with the trigger
// phrase (`@open-ship` by default). Case does not matter.

export type ReviewCommandMode = "once" | "always" | "stop";

export type Command =
	| { readonly kind: "review"; readonly mode: ReviewCommandMode }
	/** A Command that no Agent reads yet: the words after the trigger phrase. */
	| { readonly kind: "other"; readonly words: readonly string[] };

const REVIEW_MODES: Readonly<Record<string, ReviewCommandMode>> = {
	once: "once",
	always: "always",
	stop: "stop",
	off: "stop",
	pause: "stop",
};

/** The Command in a comment, or `undefined` when the first line does not start with the trigger phrase. */
export function parseCommand(body: string, triggerPhrase: string): Command | undefined {
	const line = (body.split(/\r?\n/, 1)[0] ?? "").trim();
	const phrase = triggerPhrase.trim().toLowerCase();
	if (!line.toLowerCase().startsWith(phrase)) return undefined;
	const rest = line.slice(phrase.length);
	if (rest !== "" && !/^\s/.test(rest)) return undefined;
	const words = rest.trim().split(/\s+/).filter(Boolean).map((w) => w.toLowerCase());
	if (words[0] === "review") {
		if (words.length === 1) return { kind: "review", mode: "once" };
		const mode = words.length === 2 ? REVIEW_MODES[words[1]!] : undefined;
		if (mode) return { kind: "review", mode };
	}
	return { kind: "other", words };
}

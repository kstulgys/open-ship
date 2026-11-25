// Path patterns of a Rule. A pattern is a glob from the Repo root: `*` matches within one folder, `**` matches any
// number of folders, `?` matches one character, and a pattern that ends in `/` matches everything under that folder.
// A pattern that starts with `!` excludes. Patterns apply in order and the last one that matches a path decides.

/** A compiled list of path patterns. */
export interface PathMatcher {
	matches(path: string): boolean;
}

export function compilePaths(patterns: readonly string[]): PathMatcher {
	const compiled = patterns.map((pattern) => {
		const exclude = pattern.startsWith("!");
		return { exclude, regex: globRegex(exclude ? pattern.slice(1) : pattern) };
	});
	return {
		matches(path) {
			let matched = false;
			for (const { exclude, regex } of compiled) {
				if (regex.test(path)) matched = !exclude;
			}
			return matched;
		},
	};
}

/** Why a glob pattern cannot be used, or `undefined` when it is valid. */
export function patternError(pattern: string): string | undefined {
	const body = pattern.startsWith("!") ? pattern.slice(1) : pattern;
	if (body.trim() === "") return "is empty";
	if (body.startsWith("/")) return "must be relative to the Repo root (no leading /)";
	if (body.split("/").some((part) => part === "." || part === "..")) return "must not contain . or .. folders";
	return undefined;
}

function globRegex(glob: string): RegExp {
	const pattern = glob.endsWith("/") ? `${glob}**` : glob;
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i]!;
		if (c === "*") {
			if (pattern[i + 1] === "*") {
				const slashBefore = i === 0 || pattern[i - 1] === "/";
				const slashAfter = pattern[i + 2] === "/";
				if (slashBefore && slashAfter) {
					out += "(?:.*/)?";
					i += 2;
				} else {
					out += ".*";
					i += 1;
				}
			} else out += "[^/]*";
		} else if (c === "?") out += "[^/]";
		else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

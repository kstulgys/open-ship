// Path patterns of a Rule. A pattern is a glob from the Repo root: `*` matches within one folder, `**` matches any
// number of folders, `?` matches one character, and a pattern that ends in `/` matches everything under that folder.
// `{a,b}` matches one of its texts (no nesting). `[ab]`, `[a-z]` and `[!a]` match one character of a set inside one
// folder name. A pattern that starts with `!` excludes. Patterns apply in order and the last one that matches a path
// decides.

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
	let brace = false;
	for (let i = 0; i < body.length; i++) {
		const c = body[i]!;
		if (c === "[") {
			const end = setEnd(body, i);
			if (end === undefined) return "has a [ with no ] in the same folder name";
			i = end;
		} else if (c === "{") {
			if (brace) return "must not put {...} inside {...}";
			brace = true;
		} else if (c === "}") brace = false;
	}
	if (brace) return "has a { with no }";
	return undefined;
}

/**
 * The index of the `]` that ends the set that starts at `start`, in the same folder name. A set holds at least one
 * character after its `!`, so `[]]` and `[!]]` are sets of `]`.
 */
function setEnd(glob: string, start: number): number | undefined {
	const first = glob[start + 1] === "!" ? start + 2 : start + 1;
	for (let i = first + 1; i < glob.length; i++) {
		if (glob[first] === "/" || glob[i] === "/") return undefined;
		if (glob[i] === "]") return i;
	}
	return undefined;
}

/** Each pattern that a pattern with `{a,b}` alternatives stands for. Sets (`[...]`) stay as they are. */
function expandBraces(glob: string): string[] {
	for (let i = 0; i < glob.length; i++) {
		if (glob[i] === "[") {
			i = setEnd(glob, i) ?? i;
			continue;
		}
		if (glob[i] !== "{") continue;
		const end = glob.indexOf("}", i);
		const rest = expandBraces(glob.slice(end + 1));
		return glob
			.slice(i + 1, end)
			.split(",")
			.flatMap((option) => rest.map((tail) => glob.slice(0, i) + option + tail));
	}
	return [glob];
}

function globRegex(glob: string): RegExp {
	return new RegExp("^(?:" + expandBraces(glob).map(patternRegex).join("|") + ")$");
}

function patternRegex(glob: string): string {
	const pattern = glob.endsWith("/") ? glob + "**" : glob;
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i]!;
		const end = c === "[" ? setEnd(pattern, i) : undefined;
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
		else if (end !== undefined) {
			const negate = pattern[i + 1] === "!";
			const set = pattern.slice(negate ? i + 2 : i + 1, end).replace(/[\\^[\]]/g, (s) => "\\" + s);
			out += negate ? "[^/" + set + "]" : "[" + set + "]";
			i = end;
		} else out += c.replace(/[.+^${}()|[\]\\]/g, (s) => "\\" + s);
	}
	return out;
}

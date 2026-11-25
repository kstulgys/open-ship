// Helpers that read a unified diff as the Forge returns it.

/** One file in a diff, with the git file modes the diff names (`120000` is a symlink, `160000` a submodule). */
export interface DiffFile {
	/** The path on the new side; a removed file keeps its old path. */
	readonly path: string;
	readonly oldPath: string;
	readonly status: "added" | "removed" | "modified" | "renamed";
	readonly mode: string | undefined;
	readonly oldMode: string | undefined;
	readonly additions: number;
	readonly deletions: number;
}

const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * A path as git writes it in a diff. Git puts a path in double quotes and escapes it C-style (`\t`, `\"`, `\303\274`)
 * when it has a control character, a quote, a backslash or a byte above 0x7f. The octal escapes are UTF-8 bytes.
 */
export function unquoteGitPath(raw: string): string {
	if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw;
	const bytes: number[] = [];
	const body = raw.slice(1, -1);
	for (let i = 0; i < body.length; i++) {
		const char = body[i]!;
		if (char !== "\\") {
			bytes.push(...Buffer.from(char, "utf8"));
			continue;
		}
		const next = body[i + 1] ?? "";
		const octal = /^[0-7]{3}/.exec(body.slice(i + 1));
		if (octal) {
			bytes.push(Number.parseInt(octal[0], 8));
			i += 3;
		} else if (next in ESCAPES) {
			bytes.push(ESCAPES[next]!);
			i += 1;
		} else bytes.push(92);
	}
	return Buffer.from(bytes).toString("utf8");
}

/** Read one quoted (`"..."`) or bare path from the start of `text`, and what follows it. */
function takePath(text: string): { raw: string; rest: string } | undefined {
	if (!text.startsWith('"')) return undefined;
	for (let i = 1; i < text.length; i++) {
		if (text[i] === "\\") i++;
		else if (text[i] === '"') return { raw: text.slice(0, i + 1), rest: text.slice(i + 1) };
	}
	return undefined;
}

/**
 * The old and new paths of a `diff --git` header line, without the `a/` and `b/` prefixes, or `undefined` when the
 * line is not one. Either side can be C-quoted. A bare path with a space is split where both sides name the same path.
 */
export function diffGitHeaderPaths(line: string): { oldPath: string; path: string } | undefined {
	if (!line.startsWith("diff --git ")) return undefined;
	const text = line.slice("diff --git ".length);
	const strip = (raw: string, prefix: string) => {
		const path = unquoteGitPath(raw);
		return path.startsWith(prefix) ? path.slice(prefix.length) : path;
	};
	const quotedOld = takePath(text);
	if (quotedOld) return { oldPath: strip(quotedOld.raw, "a/"), path: strip(quotedOld.rest.trimStart(), "b/") };
	const quotedNew = text.indexOf(' "b/');
	if (quotedNew !== -1 && text.endsWith('"')) return { oldPath: strip(text.slice(0, quotedNew), "a/"), path: strip(text.slice(quotedNew + 1), "b/") };
	for (let i = text.indexOf(" b/"); i !== -1; i = text.indexOf(" b/", i + 1)) {
		const oldSide = text.slice(0, i);
		const newSide = text.slice(i + 1);
		if (oldSide.slice(2) === newSide.slice(2)) return { oldPath: strip(oldSide, "a/"), path: strip(newSide, "b/") };
	}
	const bare = /^a\/(.+?) b\/(.+)$/.exec(text);
	return bare ? { oldPath: bare[1]!, path: bare[2]! } : undefined;
}

/** The path of a `---` or `+++` line (or a `rename from`/`rename to` value) without its prefix; `null` for `/dev/null`. */
export function diffSidePath(raw: string, prefix: "a/" | "b/" | ""): string | null {
	const trimmed = raw.replace(/\t.*$/, "").trim();
	if (trimmed === "/dev/null") return null;
	const path = unquoteGitPath(trimmed);
	return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Every file of a unified diff in `git diff` format, in diff order. */
export function diffFiles(diff: string): DiffFile[] {
	const files: DiffFile[] = [];
	let current: { -readonly [K in keyof DiffFile]: DiffFile[K] } | undefined;
	let inHunk = false;
	for (const line of diff.split("\n")) {
		const header = diffGitHeaderPaths(line);
		if (header) {
			current = {
				path: header.path,
				oldPath: header.oldPath,
				status: header.oldPath === header.path ? "modified" : "renamed",
				mode: undefined,
				oldMode: undefined,
				additions: 0,
				deletions: 0,
			};
			files.push(current);
			inHunk = false;
			continue;
		}
		if (!current) continue;
		if (line.startsWith("@@")) {
			inHunk = true;
			continue;
		}
		if (inHunk) {
			if (line.startsWith("+")) current.additions++;
			else if (line.startsWith("-")) current.deletions++;
			continue;
		}
		let m: RegExpExecArray | null;
		if (line.startsWith("--- ")) {
			const oldPath = diffSidePath(line.slice(4), "a/");
			if (oldPath !== null) current.oldPath = oldPath;
		} else if (line.startsWith("+++ ")) {
			const path = diffSidePath(line.slice(4), "b/");
			if (path !== null) current.path = path;
		} else if (line.startsWith("rename from ")) current.oldPath = diffSidePath(line.slice(12), "") ?? current.oldPath;
		else if (line.startsWith("rename to ")) current.path = diffSidePath(line.slice(10), "") ?? current.path;
		else if ((m = /^new file mode (\d+)/.exec(line))) {
			current.status = "added";
			current.mode = m[1];
		} else if ((m = /^deleted file mode (\d+)/.exec(line))) {
			current.status = "removed";
			current.oldMode = m[1];
		} else if ((m = /^old mode (\d+)/.exec(line))) current.oldMode = m[1];
		else if ((m = /^new mode (\d+)/.exec(line))) current.mode = m[1];
		else if ((m = /^index \S+ (\d+)$/.exec(line))) {
			current.mode ??= m[1];
			current.oldMode ??= m[1];
		}
	}
	return files;
}

/** The paths that a diff changes, on the new side (a deleted file keeps its old path). */
export function changedPaths(diff: string): string[] {
	return diffFiles(diff).map((file) => file.path);
}

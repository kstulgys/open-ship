// Reading a unified diff: which new-side lines GitHub accepts inline comments on, and the part of the diff for one file.

interface FileSection {
	/** Path in the new version; `null` for a deleted file. */
	readonly path: string | null;
	readonly oldPath: string | null;
	readonly lines: string[];
	/** New-side line numbers inside a hunk (added or context lines). */
	readonly commentable: Set<number>;
}

function stripPrefix(raw: string, prefix: "a/" | "b/"): string | null {
	let path = raw.trim();
	if (path === "/dev/null") return null;
	if (path.startsWith('"') && path.endsWith('"')) path = JSON.parse(path) as string;
	return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function parse(diff: string): FileSection[] {
	const sections: FileSection[] = [];
	let current: { path: string | null; oldPath: string | null; lines: string[]; commentable: Set<number> } | undefined;
	let newLine = 0;
	let inHunk = false;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			current = { path: null, oldPath: null, lines: [], commentable: new Set() };
			sections.push(current);
			inHunk = false;
		}
		if (!current) continue;
		current.lines.push(line);
		if (!inHunk && line.startsWith("--- ")) {
			current.oldPath = stripPrefix(line.slice(4), "a/");
			continue;
		}
		if (!inHunk && line.startsWith("+++ ")) {
			current.path = stripPrefix(line.slice(4), "b/");
			continue;
		}
		const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
		if (hunk) {
			newLine = Number(hunk[1]);
			inHunk = true;
			continue;
		}
		if (!inHunk) continue;
		if (line.startsWith("+") || line.startsWith(" ")) {
			current.commentable.add(newLine);
			newLine++;
		}
	}
	return sections;
}

/** The lines of each file that an inline review comment can point at (the RIGHT side of each hunk). */
export function commentableLines(diff: string): Map<string, Set<number>> {
	const result = new Map<string, Set<number>>();
	for (const section of parse(diff)) {
		if (section.path !== null) result.set(section.path, section.commentable);
	}
	return result;
}

/** The part of the diff that changes `path`, or `undefined` when the diff does not touch it. */
export function fileDiff(diff: string, path: string): string | undefined {
	const section = parse(diff).find((s) => s.path === path || s.oldPath === path);
	return section?.lines.join("\n").trimEnd();
}

/** Every file that the diff changes: the new path, and the old path of a deleted or renamed file. */
export function changedFiles(diff: string): string[] {
	const paths = new Set<string>();
	for (const section of parse(diff)) {
		if (section.path !== null) paths.add(section.path);
		if (section.oldPath !== null) paths.add(section.oldPath);
	}
	return [...paths];
}

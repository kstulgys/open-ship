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

/** Every file of a unified diff in `git diff` format, in diff order. */
export function diffFiles(diff: string): DiffFile[] {
	const files: DiffFile[] = [];
	let current: { -readonly [K in keyof DiffFile]: DiffFile[K] } | undefined;
	let inHunk = false;
	for (const line of diff.split("\n")) {
		const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
		if (header) {
			current = {
				path: header[2]!,
				oldPath: header[1]!,
				status: header[1] === header[2] ? "modified" : "renamed",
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
		if ((m = /^new file mode (\d+)/.exec(line))) {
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
	const paths: string[] = [];
	for (const match of diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) paths.push(match[2]!);
	return paths;
}

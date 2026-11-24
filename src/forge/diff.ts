// Helpers that read a unified diff as the Forge returns it.

/** The paths that a diff changes, on the new side (a deleted file keeps its old path). */
export function changedPaths(diff: string): string[] {
	const paths: string[] = [];
	for (const match of diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) paths.push(match[2]!);
	return paths;
}

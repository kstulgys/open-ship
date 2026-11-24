// Helpers for Approvals tests: diffs and Policy Rules.

export type DiffEntry = string | { path: string; mode?: string; status?: "added" | "removed" | "modified" };

/** A unified diff in `git diff` format that changes each file by one line. */
export function diffOf(...entries: DiffEntry[]): string {
	return entries
		.map((entry) => {
			const { path, mode = "100644", status = "modified" } = typeof entry === "string" ? { path: entry } : entry;
			const head = [`diff --git a/${path} b/${path}`];
			if (status === "added") head.push(`new file mode ${mode}`, "index 0000000..1111111", "--- /dev/null", `+++ b/${path}`, "@@ -0,0 +1 @@", "+new");
			else if (status === "removed") head.push(`deleted file mode ${mode}`, "index 1111111..0000000", `--- a/${path}`, "+++ /dev/null", "@@ -1 +0,0 @@", "-old");
			else head.push(`index 1111111..2222222 ${mode}`, `--- a/${path}`, `+++ b/${path}`, "@@ -1 +1 @@", "-old", "+new");
			return head.join("\n");
		})
		.join("\n")
		.concat("\n");
}

export function rule(purpose: string, paths: string[], openShip: string, seats?: unknown): Record<string, unknown> {
	return { purpose, paths, verdict: { open_ship: openShip, ...(seats !== undefined && { seats }) } };
}

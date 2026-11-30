// The Rule reach: for each Rule, the changed files that it reaches. It holds the Nested Policy rule. For each changed
// file, the nearest Policy with a Rule that applies decides, and a Rule of a Policy above it counts only with
// `nested: inherit`. The caller tells which reached Rules apply.
import type { DiffFile } from "../forge/diff.ts";
import { compilePaths } from "./paths.ts";
import { folderDepth, inFolder, type PlacedPolicy, type PolicyMode, type Rule } from "./policy.ts";

/** A Rule that reaches changed files, with its Policy. */
export interface ReachedRule {
	readonly rule: Rule;
	readonly policy: PlacedPolicy;
	/**
	 * The changed files that the Rule reaches: the Rule's paths match the old or the new path of the file, relative to
	 * the folder of the Policy, and no nearer Policy decides that path. With `nested: inherit`, a path that a nearer
	 * Policy decides counts too.
	 */
	readonly files: readonly DiffFile[];
}

/** Whether a reached Rule applies. Only a Rule that applies decides its files for the Policies above it. */
export type Applies = (reached: ReachedRule) => boolean | Promise<boolean>;

/**
 * The mode of the Approvals Check: `enforce` when a Policy in Enforce mode holds a changed file, `observe` otherwise.
 * The root Policy holds every file, and a Nested Policy the files in its folder.
 */
export function policiesMode(policies: readonly PlacedPolicy[], files: readonly DiffFile[]): PolicyMode {
	const holds = (p: PlacedPolicy) => files.some((f) => inFolder(p.folder, f.path) !== undefined || inFolder(p.folder, f.oldPath) !== undefined);
	return policies.some((p) => p.policy.mode === "enforce" && holds(p)) ? "enforce" : "observe";
}

/**
 * Walk the Rules of the Policies that count, and give each Rule that reaches a changed file to `applies`, one at a
 * time, in order. In an Enforce mode Check, a Policy in Observe mode counts nowhere. The deepest Policies come first,
 * and Policies at the same depth keep their order. A path that a Policy decides (a Rule of it applies there) counts for
 * a Policy above it only through `nested: inherit` Rules. The Rules of one Policy do not replace each other: the paths
 * that a Policy decides count as decided only after all its Rules. The result is each reached Rule, in walk order.
 */
export async function walkRuleReach(policies: readonly PlacedPolicy[], files: readonly DiffFile[], applies: Applies): Promise<ReachedRule[]> {
	const mode = policiesMode(policies, files);
	const counting = policies
		.filter((p) => mode === "observe" || p.policy.mode === "enforce")
		.sort((a, b) => folderDepth(b.folder) - folderDepth(a.folder));
	const reached: ReachedRule[] = [];
	const decided = new Set<string>();
	for (const policy of counting) {
		const decides: string[] = [];
		for (const rule of policy.policy.rules) {
			const matcher = compilePaths(rule.paths);
			const counts = (path: string) => {
				const relative = inFolder(policy.folder, path);
				return relative !== undefined && matcher.matches(relative) && (rule.nested === "inherit" || !decided.has(path));
			};
			const matched = files.filter((f) => pathsOf(f).some(counts));
			if (matched.length === 0) continue;
			const reach: ReachedRule = { rule, policy, files: matched };
			reached.push(reach);
			if (await applies(reach)) for (const f of matched) decides.push(...pathsOf(f).filter(counts));
		}
		for (const path of decides) decided.add(path);
	}
	return reached;
}

/** The paths of a changed file: its new path, and its old path when the change renames it. */
function pathsOf(file: DiffFile): string[] {
	return file.oldPath === file.path ? [file.path] : [file.path, file.oldPath];
}

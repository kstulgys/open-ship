// The Rule reach: for each Rule, the changed files for which it can count. It holds the Nested Policy rule. For each
// changed file, the nearest Policy with a Rule that applies decides, and a Rule of a Policy above it counts only with
// `nested: inherit`. The caller decides which Rules that can count apply.
import type { DiffFile } from "../forge/diff.ts";
import { compilePaths } from "./paths.ts";
import { folderDepth, inFolder, type PlacedPolicy, type PolicyMode, type Rule } from "./policy.ts";

/** A Rule that can count for changed files, with its Policy. */
export interface CountingRule {
	readonly rule: Rule;
	readonly policy: PlacedPolicy;
	/**
	 * The changed files for which the Rule can count: the Rule's paths match the old or the new path of the file,
	 * relative to the folder of the Policy, and no nearer Policy decides that path. With `nested: inherit`, a path that a
	 * nearer Policy decides counts too.
	 */
	readonly files: readonly DiffFile[];
}

/**
 * Decide a Rule that can count, and tell whether it applies. Only a Rule that applies decides its files for the
 * Policies above it. The Approvals evaluation reads the conditions of the Rule here and records what the Rule asks for.
 * The Classifier call planning reads no condition: a Rule applies there only when it surely applies.
 */
export type DecideRule = (counting: CountingRule) => boolean | Promise<boolean>;

/**
 * The mode of the Approvals Check: `enforce` when a Policy in Enforce mode holds a changed file, `observe` otherwise.
 * The root Policy holds every file, and a Nested Policy the files in its folder.
 */
export function policiesMode(policies: readonly PlacedPolicy[], files: readonly DiffFile[]): PolicyMode {
	const holds = (p: PlacedPolicy) => files.some((f) => inFolder(p.folder, f.path) !== undefined || inFolder(p.folder, f.oldPath) !== undefined);
	return policies.some((p) => p.policy.mode === "enforce" && holds(p)) ? "enforce" : "observe";
}

/**
 * Whether a Rule surely applies before Open Ship reads a condition: it has a Verdict and no `if`. A Rule with an `if`
 * can still apply, but only when its condition is true.
 */
export function surelyApplies({ rule }: CountingRule): boolean {
	return rule.verdict !== undefined && rule.if === undefined;
}

/**
 * Walk the Rules of the Policies that count in a Check of mode `mode` (`policiesMode`), and give each Rule that can
 * count for a changed file to `decideRule`, one at a time, in order. In an Enforce mode Check, a Policy in Observe
 * mode counts nowhere. The deepest Policies come first, and Policies at the same depth keep their order. A path that a
 * Policy decides (a Rule of it applies there) counts for a Policy above it only through `nested: inherit` Rules. The
 * Rules of one Policy do not replace each other: the paths that a Policy decides count as decided only after all its
 * Rules. The result is each Rule that can count, in walk order.
 */
export async function walkRuleReach(
	policies: readonly PlacedPolicy[],
	mode: PolicyMode,
	files: readonly DiffFile[],
	decideRule: DecideRule,
): Promise<CountingRule[]> {
	const counting = policies
		.filter((p) => mode === "observe" || p.policy.mode === "enforce")
		.sort((a, b) => folderDepth(b.folder) - folderDepth(a.folder));
	const rules: CountingRule[] = [];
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
			const counted: CountingRule = { rule, policy, files: matched };
			rules.push(counted);
			if (await decideRule(counted)) for (const f of matched) decides.push(...pathsOf(f).filter(counts));
		}
		for (const path of decides) decided.add(path);
	}
	return rules;
}

/** The paths of a changed file: its new path, and its old path when the change renames it. */
function pathsOf(file: DiffFile): string[] {
	return file.oldPath === file.path ? [file.path] : [file.path, file.oldPath];
}

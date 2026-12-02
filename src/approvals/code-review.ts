// The built-in Classifier `open-ship/code_review`: `pass` when the Review of the head commit left no Important Finding
// open, otherwise `fail`. It reads the Review of the head commit and the Findings of the pull request through the
// Review result module. A Policy that reads it starts that Review when none exists, and the Review's end evaluates the
// Policy again. A call such as `open-ship/code_review(level=deep)` asks for a Review at that level or deeper: a Review
// that ran at a lower level does not count, and the Policy starts one at the level it asks for.
//
// A person can resolve a Finding with `@open-ship approvals resolve <id>`. The Finding resolution is recorded with the
// person's login; each Rule decides with its `findings.resolution` whether it counts.
import type { PullRequestRef } from "../forge/forge.ts";
import { REVIEW_LEVELS, type ReviewLevel } from "../instance-config/instance-config.ts";
import type { Severity } from "../review/findings.ts";
import type { PullRequestFinding, ReviewOfHead } from "../review/result.ts";
import type { ClassifierValue, ReviewFinding } from "./conditions.ts";

export interface CodeReviewResult {
	readonly value: ClassifierValue;
}

/**
 * Start a Review of the head commit; false when none can start (for example at a Spend limit). `asked`: the Review
 * level that the Policy asks for, and the level of the Review that ran too low (`unknown` when it recorded none).
 */
export type RequestReview = (
	pr: PullRequestRef,
	headSha: string,
	asked?: { readonly level: ReviewLevel; readonly replaces?: ReviewLevel | "unknown" },
) => Promise<boolean>;

/** What `open-ship/code_review` reads, from the readers of the Review result module. */
export interface CodeReviewReads {
	/** The Review of the head commit. */
	readonly review: () => Promise<ReviewOfHead>;
	/** The Findings of the pull request. It is read only for a Review that answered. */
	readonly findings: () => Promise<readonly PullRequestFinding[]>;
}

/** The people who resolved each Finding with a Command, by Finding ID. */
export type FindingResolutions = Readonly<Record<string, readonly string[]>>;

/** The most Finding IDs that one `approvals resolve` Command takes. */
export const MAX_RESOLVE_IDS = 8;

/**
 * The answer of `open-ship/code_review` on the head commit `headSha`. `askedLevel`: the Review level that the Policy
 * asks for; none when no call names one.
 */
export async function readCodeReview(
	pr: PullRequestRef,
	headSha: string,
	reads: CodeReviewReads,
	requestReview: RequestReview,
	resolutions: FindingResolutions = {},
	askedLevel?: ReviewLevel,
): Promise<CodeReviewResult> {
	const review = await reads.review();
	if (review.state === "none") {
		const started = await requestReview(pr, headSha, askedLevel && { level: askedLevel });
		return { value: started ? "pending" : "error" };
	}
	if (review.state === "running") return { value: "pending" };
	// A Review below the level that the Policy asks for does not count: a Review at that level replaces it.
	if (askedLevel && (review.level === "unknown" || REVIEW_LEVELS.indexOf(review.level) < REVIEW_LEVELS.indexOf(askedLevel))) {
		const started = await requestReview(pr, headSha, { level: askedLevel, replaces: review.level });
		return { value: started ? "pending" : "error" };
	}
	// A Review with no result (it did not finish, or a Spend limit stopped it) gives no answer.
	if (review.state === "no-result") return { value: "error" };

	const findings: ReviewFinding[] = [];
	const ids = new Set<string>();
	const add = (id: string | undefined, severity: Severity) => {
		if (severity === "pre_existing") return;
		if (id !== undefined && ids.has(id)) return;
		if (id !== undefined) ids.add(id);
		// A Finding of a Review from before Finding IDs has no ID, so no Command can resolve it.
		findings.push({ id: id ?? "", severity, resolvedBy: id === undefined ? [] : (resolutions[id] ?? []) });
	};
	for (const f of review.findings) add(f.id, f.severity);
	// An open Finding thread of an earlier Review also counts, and so does a thread that a Command resolved: a person
	// whose resolution does not count for the Rule cannot take a Finding away by resolving its thread.
	for (const f of await reads.findings()) {
		// A Finding of a custom Classifier counts for that Classifier (`repo/<name>.severity`), not for the Review.
		if (f.source !== "review" || f.thread === undefined) continue;
		const byCommand = f.id !== undefined && resolutions[f.id] !== undefined;
		if (f.thread.resolved && !byCommand) continue;
		add(f.id, f.severity);
	}
	// A Review from before the answer time was recorded has no time: its answer never gets too old.
	return { value: { findings, ...(review.answeredAt !== undefined && { answeredAt: review.answeredAt }) } };
}

/** Whether a result of `open-ship/code_review` has an Important Finding that nobody resolved. */
export function hasOpenImportantFinding(value: ClassifierValue | undefined): boolean {
	if (value === "fail") return true;
	if (typeof value !== "object" || !("findings" in value)) return false;
	return value.findings.some((f) => f.severity === "important" && f.resolvedBy.length === 0);
}

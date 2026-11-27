// The built-in Classifier `open-ship/code_review`: `pass` when the Review of the head commit left no Important Finding
// open, otherwise `fail`. It reads the "Open Ship Review" Check of the head commit and the Review's threads. A Policy
// that reads it starts that Review when none exists, and the Review's end evaluates the Policy again. A call such as
// `open-ship/code_review(level=deep)` asks for a Review at that level or deeper: a Review that ran at a lower level does
// not count, and the Policy starts one at the level it asks for.
import type { Json } from "../durable/durable.ts";
import type { Forge, PullRequestRef } from "../forge/forge.ts";
import { REVIEW_LEVELS, type ReviewLevel } from "../instance-config/instance-config.ts";
import { FINDING_MARKER } from "../review/findings.ts";
import { reviewLevelKey, reviewRunName } from "../review/review.ts";
import type { ClassifierValue } from "./conditions.ts";

/** An Important Finding of the Review that is still open. */
export interface OpenFinding {
	readonly path: string;
	readonly line: number;
	readonly body: string;
}

export interface CodeReviewResult {
	readonly value: ClassifierValue;
	/** The open Important Findings that have a thread: the items that a commit can fix. */
	readonly openFindings: readonly OpenFinding[];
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

/** The Review level that a Policy asks for, and how to read the level that a Review of the head commit ran at. */
export interface AskedLevel {
	readonly level: ReviewLevel;
	readonly readRecord: (key: string) => Promise<Json | null>;
}

const SEVERITY_LINE = /<!-- open-ship-severity: (\{.*?\}) -->/;
const IMPORTANT = "**Important**";

export async function readCodeReview(
	forge: Forge,
	pr: PullRequestRef,
	headSha: string,
	requestReview: RequestReview,
	asked?: AskedLevel,
): Promise<CodeReviewResult> {
	const externalId = reviewRunName(pr.repo, pr.number, headSha);
	const check = await forge.findCheck(pr.repo, headSha, externalId);
	if (!check) {
		const started = await requestReview(pr, headSha, asked && { level: asked.level });
		return { value: started ? "pending" : "error", openFindings: [] };
	}
	if (check.status !== "completed") return { value: "pending", openFindings: [] };
	if (asked) {
		// A Review below the level that the Policy asks for does not count: a Review at that level replaces it.
		const ran = (await asked.readRecord(reviewLevelKey(externalId))) as ReviewLevel | null;
		if (ran === null || REVIEW_LEVELS.indexOf(ran) < REVIEW_LEVELS.indexOf(asked.level)) {
			const started = await requestReview(pr, headSha, { level: asked.level, replaces: ran ?? "unknown" });
			return { value: started ? "pending" : "error", openFindings: [] };
		}
	}
	// A Review with no Severity line has no result (it did not finish, or a Spend limit stopped it).
	const line = SEVERITY_LINE.exec(`${check.output?.summary ?? ""}\n${check.output?.text ?? ""}`);
	let important: number;
	try {
		important = Number((JSON.parse(line?.[1] ?? "null") as { important?: unknown } | null)?.important);
	} catch {
		important = Number.NaN;
	}
	if (!Number.isInteger(important)) return { value: "error", openFindings: [] };
	const openFindings = (await forge.listReviewThreads(pr))
		.filter((t) => !t.resolved)
		.map((t) => ({ thread: t, first: t.comments[0]?.body ?? "" }))
		.filter(({ first }) => first.includes(FINDING_MARKER) && first.includes(IMPORTANT))
		.map(({ thread, first }) => ({
			path: thread.path,
			line: thread.line,
			body: first.replace(FINDING_MARKER, "").replace(/^\S+ \*\*Important\*\*\s*/u, "").trim(),
		}));
	return { value: important > 0 || openFindings.length > 0 ? "fail" : "pass", openFindings };
}

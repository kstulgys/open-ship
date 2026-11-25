// The built-in Classifier `open-ship/code_review`: `pass` when the Review of the head commit left no Important Finding
// open, otherwise `fail`. It reads the "Open Ship Review" Check of the head commit and the Review's threads. A Policy
// that reads it starts that Review when none exists, and the Review's end evaluates the Policy again.
import type { Forge, PullRequestRef } from "../forge/forge.ts";
import { FINDING_MARKER } from "../review/findings.ts";
import { reviewRunName } from "../review/review.ts";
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

/** Start a Review of the head commit; false when none can start (for example at a Spend limit). */
export type RequestReview = (pr: PullRequestRef, headSha: string) => Promise<boolean>;

const SEVERITY_LINE = /<!-- open-ship-severity: (\{.*?\}) -->/;
const IMPORTANT = "**Important**";

export async function readCodeReview(
	forge: Forge,
	pr: PullRequestRef,
	headSha: string,
	requestReview: RequestReview,
): Promise<CodeReviewResult> {
	const check = await forge.findCheck(pr.repo, headSha, reviewRunName(pr.repo, pr.number, headSha));
	if (!check) {
		const started = await requestReview(pr, headSha);
		return { value: started ? "pending" : "error", openFindings: [] };
	}
	if (check.status !== "completed") return { value: "pending", openFindings: [] };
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

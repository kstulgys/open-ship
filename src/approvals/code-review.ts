// The built-in Classifier `open-ship/code_review`: `pass` when the Review of the head commit left no Important Finding
// open, otherwise `fail`. It reads the "Open Ship Review" Check of the head commit and the Review's threads. A Policy
// that reads it starts that Review when none exists, and the Review's end evaluates the Policy again. A call such as
// `open-ship/code_review(level=deep)` asks for a Review at that level or deeper: a Review that ran at a lower level does
// not count, and the Policy starts one at the level it asks for.
//
// A person can resolve a Finding with `@open-ship approvals resolve <id>`. The Finding resolution is recorded with the
// person's login; each Rule decides with its `findings.resolution` whether it counts.
import type { Json } from "../durable/durable.ts";
import type { Forge, PullRequestRef } from "../forge/forge.ts";
import { REVIEW_LEVELS, type ReviewLevel } from "../instance-config/instance-config.ts";
import { parseFindingComment, readFindingsLine, type Severity } from "../review/findings.ts";
import { reviewAnsweredKey, reviewLevelKey, reviewRunName } from "../review/review.ts";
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

/** The Review level that a Policy asks for, and how to read the level that a Review of the head commit ran at. */
export interface AskedLevel {
	readonly level: ReviewLevel;
	readonly readRecord: (key: string) => Promise<Json | null>;
}

/** The people who resolved each Finding with a Command, by Finding ID. */
export type FindingResolutions = Readonly<Record<string, readonly string[]>>;

/** The most Finding IDs that one `approvals resolve` Command takes. */
export const MAX_RESOLVE_IDS = 8;

const SEVERITY_LINE = /<!-- open-ship-severity: (\{.*?\}) -->/;

/** A Finding of a pull request that has an ID: in the head commit's Review, or in a Finding thread of any Review. */
export interface PullRequestFinding {
	readonly id: string;
	readonly severity: Severity;
	/** The thread that carries the Finding; none for a Finding outside the diff. */
	readonly threadId?: string;
	readonly threadResolved?: boolean;
	/** The custom Classifier that posted the Finding; none for a Finding of a Review. */
	readonly classifier?: string;
}

/** Every Finding of a pull request that has an ID, once each: the ones the Commands can name. */
export async function listFindings(forge: Forge, pr: PullRequestRef, headSha: string): Promise<PullRequestFinding[]> {
	const found = new Map<string, PullRequestFinding>();
	for (const thread of await forge.listReviewThreads(pr)) {
		const parsed = parseFindingComment(thread.comments[0]?.body ?? "");
		if (parsed?.id === undefined || found.has(parsed.id)) continue;
		// Another bot or a person can copy the marker of a Classifier's Finding, so only this Instance's own counts as one.
		if (parsed.classifier !== undefined && thread.comments[0]?.mine !== true) continue;
		found.set(parsed.id, {
			id: parsed.id,
			severity: parsed.severity,
			threadId: thread.id,
			threadResolved: thread.resolved,
			...(parsed.classifier !== undefined && { classifier: parsed.classifier }),
		});
	}
	const check = await forge.findCheck(pr.repo, headSha, reviewRunName(pr.repo, pr.number, headSha));
	for (const listed of readFindingsLine(checkText(check)) ?? []) if (!found.has(listed.id)) found.set(listed.id, listed);
	return [...found.values()];
}

function checkText(check: { output?: { summary?: string; text?: string } } | undefined): string {
	return `${check?.output?.summary ?? ""}\n${check?.output?.text ?? ""}`;
}

export async function readCodeReview(
	forge: Forge,
	pr: PullRequestRef,
	headSha: string,
	requestReview: RequestReview,
	resolutions: FindingResolutions = {},
	asked?: AskedLevel,
	readRecord?: (key: string) => Promise<Json | null>,
): Promise<CodeReviewResult> {
	const externalId = reviewRunName(pr.repo, pr.number, headSha);
	const check = await forge.findCheck(pr.repo, headSha, externalId);
	if (!check) {
		const started = await requestReview(pr, headSha, asked && { level: asked.level });
		return { value: started ? "pending" : "error" };
	}
	if (check.status !== "completed") return { value: "pending" };
	if (asked) {
		// A Review below the level that the Policy asks for does not count: a Review at that level replaces it.
		const ran = (await asked.readRecord(reviewLevelKey(externalId))) as ReviewLevel | null;
		if (ran === null || REVIEW_LEVELS.indexOf(ran) < REVIEW_LEVELS.indexOf(asked.level)) {
			const started = await requestReview(pr, headSha, { level: asked.level, replaces: ran ?? "unknown" });
			return { value: started ? "pending" : "error" };
		}
	}
	// A Review with no Severity line has no result (it did not finish, or a Spend limit stopped it).
	const text = checkText(check);
	const line = SEVERITY_LINE.exec(text);
	let counts: { important?: unknown; nit?: unknown } | null;
	try {
		counts = JSON.parse(line?.[1] ?? "null") as typeof counts;
	} catch {
		counts = null;
	}
	if (!Number.isInteger(counts?.important)) return { value: "error" };

	const findings: ReviewFinding[] = [];
	const ids = new Set<string>();
	const add = (id: string | undefined, severity: Severity) => {
		if (severity === "pre_existing") return;
		if (id !== undefined && ids.has(id)) return;
		if (id !== undefined) ids.add(id);
		findings.push({ id: id ?? "", severity, resolvedBy: id === undefined ? [] : (resolutions[id] ?? []) });
	};
	const listed = readFindingsLine(text);
	if (listed) for (const f of listed) add(f.id, f.severity);
	else {
		// A Review from before Finding IDs lists only its Severity counts; no Command can resolve its Findings.
		for (let i = 0; i < (counts!.important as number); i++) add(undefined, "important");
		for (let i = 0; i < (Number.isInteger(counts!.nit) ? (counts!.nit as number) : 0); i++) add(undefined, "nit");
	}
	// An open Finding thread of an earlier Review also counts, and so does a thread that a Command resolved: a person
	// whose resolution does not count for the Rule cannot take a Finding away by resolving its thread.
	for (const thread of await forge.listReviewThreads(pr)) {
		const parsed = parseFindingComment(thread.comments[0]?.body ?? "");
		// A Finding of a custom Classifier counts for that Classifier (`repo/<name>.severity`), not for the Review.
		if (!parsed || parsed.classifier !== undefined) continue;
		const byCommand = parsed.id !== undefined && resolutions[parsed.id] !== undefined;
		if (thread.resolved && !byCommand) continue;
		add(parsed.id, parsed.severity);
	}
	// A Review from before the completion time was recorded has no time: its answer never gets too old.
	const answeredAt = await readRecord?.(reviewAnsweredKey(externalId));
	return { value: { findings, ...(typeof answeredAt === "number" && { answeredAt }) } };
}

/** Whether a result of `open-ship/code_review` has an Important Finding that nobody resolved. */
export function hasOpenImportantFinding(value: ClassifierValue | undefined): boolean {
	if (value === "fail") return true;
	if (typeof value !== "object" || !("findings" in value)) return false;
	return value.findings.some((f) => f.severity === "important" && f.resolvedBy.length === 0);
}

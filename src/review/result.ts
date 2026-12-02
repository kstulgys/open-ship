// The Review result: what a Review writes, as its readers see it. A Review writes its result in three places: the
// "Open Ship Review" Check of the head commit, the inline Finding threads, and Durable records. This module holds the
// keys of the records and reads all three, so that a change to the Check text or a record changes one module. Only
// the Review module folder uses a record key; other modules read through the readers.
import type { Json } from "../durable/durable.ts";
import type { CheckRun, Forge, PullRequestRef, RepoRef } from "../forge/forge.ts";
import { REVIEW_LEVELS, type ReviewLevel } from "../instance-config/instance-config.ts";
import { parseFindingComment, readFindingsLine, readSeverityLine, type Severity, type SeverityCounts } from "./findings.ts";

/** Reads a Durable record. A record with no value reads as `null`. */
export type ReadRecord = (key: string) => Promise<Json | null>;

/**
 * The Review of a head commit. `none`: no Review Check of the head commit. `running`: the Check is not completed.
 * `no-result`: the Check completed with no Severity line, so the Review did not finish or a Spend limit stopped it.
 * `answered`: the Review has a result. `level` is the Review level that the Review ran at, or `unknown` when the
 * Review recorded none.
 */
export type ReviewOfHead =
	| { readonly state: "none" }
	| { readonly state: "running"; readonly level: ReviewLevel | "unknown" }
	| { readonly state: "no-result"; readonly level: ReviewLevel | "unknown" }
	| {
			readonly state: "answered";
			readonly level: ReviewLevel | "unknown";
			/** The Findings that the Check lists. A Finding of a Review from before Finding IDs has no ID. */
			readonly findings: readonly { readonly id?: string; readonly severity: Severity }[];
			/** When the Review answered, in epoch milliseconds. A Review from before this record has none. */
			readonly answeredAt?: number;
	  };

/** Where a Finding comes from: the Review, or the custom Classifier (`repo/<name>`) that posted it. */
export type FindingSource = "review" | `repo/${string}`;

/** The Finding thread that carries a Finding. */
export interface FindingThread {
	readonly id: string;
	readonly resolved: boolean;
	readonly path: string;
	readonly line: number;
	/** The text of the Finding, without its head line and its hidden markers. */
	readonly text: string;
	/** The comments after the first one, in order. */
	readonly replies: readonly { readonly author: string; readonly body: string }[];
}

/** A Finding of a pull request. */
export interface PullRequestFinding {
	/** None for a Finding thread from before Finding IDs. */
	readonly id?: string;
	readonly severity: Severity;
	readonly source: FindingSource;
	/** None for a Finding outside the diff. */
	readonly thread?: FindingThread;
}

/** The name of the Review Run of a head commit, and the external ID of its Review Check. */
export function reviewRunName(repo: RepoRef, number: number, headSha: string): string {
	return `${repo.owner}/${repo.name}#${number}/review/${headSha}`;
}

/**
 * The record that holds when the Review that last wrote the Review Check with this external ID completed with a result,
 * in epoch milliseconds: the time of the `open-ship/code_review` answer, for `max_age`.
 */
export function reviewAnsweredKey(externalId: string): string {
	return `${externalId}/answered-at`;
}

/** The record that holds the Review level of the Review that last wrote the Review Check with this external ID. */
export function reviewLevelKey(externalId: string): string {
	return `${externalId}/level`;
}

/** Read the Review of the head commit `headSha` of a pull request. */
export async function readReviewOfHead(forge: Forge, readRecord: ReadRecord, pr: PullRequestRef, headSha: string): Promise<ReviewOfHead> {
	const externalId = reviewRunName(pr.repo, pr.number, headSha);
	// A Skipped Check has another external ID, so a head commit with only a Skipped Check has no Review.
	const check = await forge.findCheck(pr.repo, headSha, externalId);
	if (!check) return { state: "none" };
	const recorded = await readRecord(reviewLevelKey(externalId));
	const level = (REVIEW_LEVELS as readonly unknown[]).includes(recorded) ? (recorded as ReviewLevel) : "unknown";
	if (check.status !== "completed") return { state: "running", level };
	const text = checkText(check);
	const counts = readSeverityLine(text);
	if (!counts) return { state: "no-result", level };
	const answeredAt = await readRecord(reviewAnsweredKey(externalId));
	return {
		state: "answered",
		level,
		findings: readFindingsLine(text) ?? countedFindings(counts),
		...(typeof answeredAt === "number" && { answeredAt }),
	};
}

/**
 * Read the Findings of a pull request: the Findings of the Finding threads, then the Findings that the Review Check of
 * the head commit lists with no thread. A Finding with an ID comes once, with its thread when it has one.
 */
export async function readPullRequestFindings(forge: Forge, pr: PullRequestRef, headSha: string): Promise<PullRequestFinding[]> {
	const found: PullRequestFinding[] = [];
	const ids = new Set<string>();
	for (const thread of await forge.listReviewThreads(pr)) {
		const [first, ...replies] = thread.comments;
		// Another bot or a person can copy the Finding marker, so only a thread that this Instance started counts.
		if (first?.mine !== true) continue;
		const parsed = parseFindingComment(first.body);
		if (!parsed) continue;
		if (parsed.id !== undefined) {
			if (ids.has(parsed.id)) continue;
			ids.add(parsed.id);
		}
		found.push({
			...(parsed.id !== undefined && { id: parsed.id }),
			severity: parsed.severity,
			source: parsed.classifier === undefined ? "review" : `repo/${parsed.classifier}`,
			thread: {
				id: thread.id,
				resolved: thread.resolved,
				path: thread.path,
				line: thread.line,
				text: parsed.text,
				replies: replies.map((c) => ({ author: c.author, body: c.body })),
			},
		});
	}
	const check = await forge.findCheck(pr.repo, headSha, reviewRunName(pr.repo, pr.number, headSha));
	for (const listed of (check && readFindingsLine(checkText(check))) ?? []) {
		if (ids.has(listed.id)) continue;
		ids.add(listed.id);
		found.push({ id: listed.id, severity: listed.severity, source: "review" });
	}
	return found;
}

function checkText(check: CheckRun): string {
	return `${check.output?.summary ?? ""}\n${check.output?.text ?? ""}`;
}

/** The Findings of a Review from before Finding IDs: one with no ID for each Important and each Nit count. */
function countedFindings(counts: SeverityCounts): { severity: Severity }[] {
	return [
		...Array.from({ length: counts.important }, () => ({ severity: "important" as const })),
		...Array.from({ length: counts.nit }, () => ({ severity: "nit" as const })),
	];
}

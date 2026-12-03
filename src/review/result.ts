// The Review result: what a Review writes, as its readers see it. A Review writes its result in three places. They
// are the "Open Ship Review" Check of the head commit, the inline Finding threads, and Durable records. This module
// holds the keys of the records and reads all three. So a change to the Check text or a record changes one module.
// Only the Review module folder uses a record key. Other modules read through the readers.
import type { Json } from "../durable/durable.ts";
import type { CheckRun, Forge, PullRequestRef, RepoRef } from "../forge/forge.ts";
import { REVIEW_LEVELS, type ReviewLevel } from "../instance-config/instance-config.ts";
import { parseFindingComment, readFindingsLine, readSeverityLine, SEVERITIES, type Severity, type SeverityCounts } from "./findings.ts";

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

/** A Finding that a Review Run recorded: the Findings of the Review and the open Findings of earlier Reviews. */
export interface RecordedFinding {
	/** None for a Finding of a Review from before Finding IDs. */
	readonly id?: string;
	readonly severity: Severity;
	readonly path: string;
	readonly line: number;
	readonly text: string;
	/** Whether a Finding thread carries the Finding: its own inline thread, or the thread of an earlier Review. */
	readonly threaded: boolean;
}

/** What one Review Run recorded. `findings` is `null` when the Run recorded no Findings: it has no result yet, or none. */
export interface ReviewRunResult {
	readonly findings: readonly RecordedFinding[] | null;
	/** The number of Finding threads of earlier Reviews that the Run resolved. */
	readonly resolvedThreads: number;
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

/** The record that holds the Findings that a Review Run recorded: its own Findings and the open ones of earlier Reviews. */
export function reviewFindingsKey(runName: string): string {
	return `${runName}/findings`;
}

/** The record that holds the IDs of the Finding threads of earlier Reviews that a Review Run resolved. */
export function reviewResolvedKey(runName: string): string {
	return `${runName}/resolved`;
}

/**
 * The record that names the newest Review Run of a head commit that recorded its Findings. A second Review of the same
 * head commit has the Run name `<name>/2`, and so on.
 */
export function newestReviewKey(repo: RepoRef, number: number, headSha: string): string {
	return `${reviewRunName(repo, number, headSha)}/newest`;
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
 * the head commit lists with no thread. A Finding with an ID comes once, with its thread when it has one. When two
 * threads carry the same Finding, the open thread wins over a resolved one. So an open Finding still counts.
 */
export async function readPullRequestFindings(forge: Forge, pr: PullRequestRef, headSha: string): Promise<PullRequestFinding[]> {
	const found: PullRequestFinding[] = [];
	const indexOfId = new Map<string, number>();
	const add = (finding: PullRequestFinding): void => {
		const index = finding.id === undefined ? undefined : indexOfId.get(finding.id);
		if (index === undefined) {
			if (finding.id !== undefined) indexOfId.set(finding.id, found.length);
			found.push(finding);
		} else if (found[index]!.thread?.resolved === true && finding.thread?.resolved === false) found[index] = finding;
	};
	for (const thread of await forge.listReviewThreads(pr)) {
		const [first, ...replies] = thread.comments;
		// Another bot or a person can copy the Finding marker, so only a thread that this Instance started counts.
		if (first?.mine !== true) continue;
		const parsed = parseFindingComment(first.body);
		if (!parsed) continue;
		add({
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
	for (const listed of (check && readFindingsLine(checkText(check))) ?? []) add({ id: listed.id, severity: listed.severity, source: "review" });
	return found;
}

/**
 * Read the recorded Findings of the head commit `headSha` of a pull request: the Findings of the newest Review Run of
 * the head commit that recorded its Findings. A head commit with no recorded Findings gives none.
 */
export async function readRecordedFindings(readRecord: ReadRecord, pr: PullRequestRef, headSha: string): Promise<RecordedFinding[]> {
	const newest = await readRecord(newestReviewKey(pr.repo, pr.number, headSha));
	// A Review from before the newest Review record has its Findings only under the first Run name.
	const runName = typeof newest === "string" ? newest : reviewRunName(pr.repo, pr.number, headSha);
	return recordedFindings(await readRecord(reviewFindingsKey(runName))) ?? [];
}

/** Read what the Review Run `runName` recorded: its Findings and the number of threads that it resolved. */
export async function readReviewRunResult(readRecord: ReadRecord, runName: string): Promise<ReviewRunResult> {
	const resolved = await readRecord(reviewResolvedKey(runName));
	return {
		findings: recordedFindings(await readRecord(reviewFindingsKey(runName))),
		resolvedThreads: Array.isArray(resolved) ? resolved.length : 0,
	};
}

/**
 * Read the Findings record of the Review Run `runName` as the Review wrote it. The dashboard shows it as it is. A Run
 * that recorded no Findings gives `null`.
 */
export async function readFindingsRecord(readRecord: ReadRecord, runName: string): Promise<Json | null> {
	return readRecord(reviewFindingsKey(runName));
}

/** The Findings of a Findings record; `null` for no record. A recorded Finding with no known Severity is left out. */
function recordedFindings(recorded: Json | null): RecordedFinding[] | null {
	if (!Array.isArray(recorded)) return null;
	const findings: RecordedFinding[] = [];
	for (const value of recorded) {
		const f = (value ?? {}) as Record<string, Json | undefined>;
		const severity = SEVERITIES.find((s) => s === f.severity);
		if (severity === undefined) continue;
		findings.push({
			...(typeof f.id === "string" && { id: f.id }),
			severity,
			path: typeof f.path === "string" ? f.path : "",
			line: typeof f.line === "number" ? f.line : 0,
			text: typeof f.body === "string" ? f.body : "",
			threaded: f.inline === true || f.earlierThread !== undefined,
		});
	}
	return findings;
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

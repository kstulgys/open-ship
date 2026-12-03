// Review continuity: a Review builds on the Findings of earlier Reviews of the same pull request. It follows up each
// open thread of an earlier Finding: the thread of a Finding that a push fixed is resolved, and the replies in a thread
// are input to the next Review, so a Finding that a reply disproves is not reported again.
import type { ReviewThread } from "../forge/forge.ts";
import { FINDING_MARKER, isClassifierFindingComment, parseFindingComment } from "./findings.ts";

export type FollowUpStatus = "fixed" | "disproved" | "open";

export type ThreadReply = { author: string; body: string };

/** A Finding of an earlier Review whose thread was open when this Review started. */
export type EarlierFinding = {
	threadId: string;
	path: string;
	line: number;
	body: string;
	replies: ThreadReply[];
	status: FollowUpStatus;
	/** The Finding ID that the thread shows; none for a thread that a Review posted before IDs. */
	findingId?: string;
};

/** Replies a follow-up reads from one thread: the last ones, each cut to a length. */
const MAX_REPLIES = 20;
const MAX_REPLY_CHARS = 4_000;

/**
 * The open threads that Open Ship's Reviews started for their Findings. The first comment must come from this Instance:
 * another bot or a person can copy the Finding marker. A Finding of a custom Classifier belongs to that Classifier.
 */
export function openFindingThreads(threads: readonly ReviewThread[]): ReviewThread[] {
	return threads.filter((t) => {
		const first = t.comments[0];
		return !t.resolved && first !== undefined && first.mine && first.body.includes(FINDING_MARKER) && !isClassifierFindingComment(first.body);
	});
}

/** The earlier Finding in a thread that Open Ship started, with its replies. Its status is `open` until a follow-up. */
export function earlierFinding(thread: ReviewThread): EarlierFinding {
	const [first, ...rest] = thread.comments;
	const parsed = parseFindingComment(first?.body ?? "");
	const body = parsed?.text ?? (first?.body ?? "").replace(FINDING_MARKER, "").trim();
	const replies = followUpReplies(rest);
	return {
		threadId: thread.id,
		path: thread.path,
		line: thread.line,
		body,
		replies,
		status: "open",
		...(parsed?.id !== undefined && { findingId: parsed.id }),
	};
}

/** The replies of a Finding thread that a model reads: no Finding comment, only the last ones, each cut to a length. */
export function followUpReplies(replies: readonly ThreadReply[]): ThreadReply[] {
	return replies
		.filter((c) => !c.body.includes(FINDING_MARKER))
		.slice(-MAX_REPLIES)
		.map((c) => ({ author: c.author, body: c.body.length > MAX_REPLY_CHARS ? `${c.body.slice(0, MAX_REPLY_CHARS)} [cut]` : c.body }));
}

function repliesText(replies: readonly ThreadReply[]): string {
	if (replies.length === 0) return "No replies.";
	return replies.map((r) => `Reply from @${r.author}:\n${r.body.trim()}`).join("\n\n");
}

/** The part of a follow-up prompt that states the earlier Finding and its replies. */
export function followUpFindingPrompt(finding: EarlierFinding): string {
	const { path, line, body } = finding;
	return [
		`An earlier Review of this pull request reported this Finding:\n\`\`\`json\n${JSON.stringify({ path, line, body }, null, 2)}\n\`\`\``,
		`\nReplies in its thread:\n\n${repliesText(finding.replies)}`,
	].join("\n");
}

/** The prompt section that gives the Lenses and the verifier the earlier Findings that are not fixed; empty when none. */
export function earlierFindingsPrompt(earlier: readonly EarlierFinding[] | null | undefined): string {
	const listed = (earlier ?? []).filter((f) => f.status !== "fixed");
	if (listed.length === 0) return "";
	const items = listed.map((f) => {
		const status = f.status === "disproved" ? "disproved: do not report it again" : "open: its thread is still open";
		return `<earlier-finding path="${f.path}" line="${f.line}" status="${status}">\n${f.body}\n\n${repliesText(f.replies)}\n</earlier-finding>`;
	});
	return `\nFindings of earlier Reviews of this pull request, with the replies in their threads. Do not report a Finding again when a reply or the code shows that it is wrong.\n\n${items.join("\n\n")}`;
}

/** The earlier Finding that a new Finding repeats: same file and line, and not fixed. */
export function matchEarlier(
	earlier: readonly EarlierFinding[] | null | undefined,
	finding: { path: string; line: number },
): EarlierFinding | undefined {
	return (earlier ?? []).find((e) => e.status !== "fixed" && e.path === finding.path && e.line === finding.line);
}

/** The note in the summary about threads that this Review resolved; none when it resolved none. */
export function resolvedNotes(earlier: readonly EarlierFinding[] | null | undefined): string[] {
	const n = (earlier ?? []).filter((f) => f.status === "fixed").length;
	if (n === 0) return [];
	return [n === 1 ? "Resolved 1 thread of an earlier Finding that a push fixed." : `Resolved ${n} threads of earlier Findings that a push fixed.`];
}

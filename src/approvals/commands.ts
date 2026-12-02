// What the Approvals Commands record on a pull request before the Policy is evaluated again: `@open-ship approve` and
// the edit or delete of its comment, `@open-ship approvals rerun` (which can vouch for a fork commit), and
// `@open-ship approvals resolve` (a Finding resolution). Each record can be written again after a restart.
import type { Json, RunContext } from "../durable/durable.ts";
import type { Forge, PullRequestRef } from "../forge/forge.ts";
import { readPullRequestFindings } from "../review/result.ts";
import type { FindingResolutions } from "./code-review.ts";
import { POLICY_PATH } from "./policy.ts";
import { pullRequestKey } from "./records.ts";

/**
 * What a Command or a comment change asks of an Approvals Run before it evaluates. `approve`: `@open-ship approve`
 * fills a Seat for its author on `sha` (a full or short SHA). `revoke`: the comment was edited or deleted. `rerun`:
 * `@open-ship approvals rerun [sha]` runs the Classifiers again; a full SHA from a maintainer also vouches for that
 * commit of a fork pull request. `resolve`: `@open-ship approvals resolve <ids>` records a Finding resolution by
 * `author` for each Finding and resolves its thread; `commentId` is the Command's comment, which a reply answers. A
 * Run from before `commentId` existed has none, and gets no reply.
 */
export type ApprovalsAction =
	| { readonly type: "approve"; readonly commentId: number; readonly author: string; readonly sha: string }
	| { readonly type: "revoke"; readonly commentId: number }
	| { readonly type: "rerun"; readonly sha?: string }
	| { readonly type: "resolve"; readonly ids: readonly string[]; readonly author: string; readonly commentId?: number };

/** A Seat filled by `@open-ship approve`, by comment ID. `at`: when Open Ship took the Command, for `max_age`. */
export type CommentApprovals = Record<string, { author: string; sha: string; at?: number }>;

const FULL_SHA = /^[0-9a-f]{40}$/;

/** Record what a Command or a comment change asks, for the pull request `ref` with the head commit `headSha`. */
export async function applyAction(forge: Forge, ref: PullRequestRef, headSha: string, action: ApprovalsAction, run: RunContext): Promise<void> {
	const key = pullRequestKey(ref);
	if (action.type === "resolve") {
		// The record comes first: the resolution counts even when a thread cannot be resolved.
		await run.updateRecord(resolutionsKey(ref), (value) => {
			const resolutions = { ...((value ?? {}) as Record<string, string[]>) };
			for (const id of action.ids) {
				const by = resolutions[id] ?? [];
				if (!by.some((login) => login.toLowerCase() === action.author.toLowerCase())) resolutions[id] = [...by, action.author];
			}
			return resolutions as Json;
		});
		for (const finding of await readPullRequestFindings(forge, ref, headSha)) {
			if (finding.id === undefined || !action.ids.includes(finding.id) || finding.thread === undefined || finding.thread.resolved) continue;
			await forge.resolveReviewThread(ref, finding.thread.id);
		}
		return;
	}
	if (action.type === "approve" || action.type === "revoke") {
		await run.updateRecord(`${key}/comment-approvals`, (value) => {
			const approvals = { ...((value ?? {}) as CommentApprovals) };
			if (action.type === "approve") approvals[String(action.commentId)] = { author: action.author, sha: action.sha.toLowerCase(), at: run.now() };
			else delete approvals[String(action.commentId)];
			return approvals as Json;
		});
		return;
	}
	const sha = action.sha?.toLowerCase();
	if (sha !== undefined && FULL_SHA.test(sha)) {
		await run.updateRecord(`${key}/vouched`, (value) => {
			const vouched = (value ?? []) as string[];
			return vouched.includes(sha) ? vouched : [...vouched, sha];
		});
	}
	// Each rerun request adds one round for the commit: the Classifiers run again under new Run names.
	await run.updateRecord(roundKey(ref, sha !== undefined && FULL_SHA.test(sha) ? sha : headSha), (value) => {
		const requests = (value ?? []) as string[];
		return requests.includes(run.runName) ? requests : [...requests, run.runName];
	});
}

/** The marker of the one reply to an `@open-ship approvals resolve` comment, so a redelivery does not post it twice. */
export function resolveReplyMarker(commentId: number): string {
	return `<!-- open-ship-resolve: ${commentId} -->`;
}

/**
 * Answer an action in a Repo with no Policy, where Approvals evaluates nothing and posts nothing. `resolve` gets one
 * reply: the threads are resolved, but no Approvals result changes. Other actions get none.
 */
export async function answerWithoutPolicy(forge: Forge, ref: PullRequestRef, defaultBranch: string, action: ApprovalsAction | undefined): Promise<void> {
	if (action?.type !== "resolve" || action.commentId === undefined) return;
	const marker = resolveReplyMarker(action.commentId);
	if ((await forge.listComments(ref)).some((c) => c.body.includes(marker))) return;
	const list = action.ids.map((id) => `\`${id}\``).join(", ");
	await forge.postComment(
		ref,
		`**Open Ship** resolves the thread of ${list}. This repository has no Approvals Policy (\`${POLICY_PATH}\` on \`${defaultBranch}\`), so the resolution changes no Approvals result.\n\n${marker}`,
	);
}

/** The Seats that `@open-ship approve` comments fill on the pull request. */
export async function readCommentApprovals(run: RunContext, ref: PullRequestRef): Promise<CommentApprovals> {
	return ((await run.readRecord(`${pullRequestKey(ref)}/comment-approvals`)) ?? {}) as CommentApprovals;
}

/** Whether a maintainer vouched for the commit `sha` of a fork pull request with `@open-ship approvals rerun <full sha>`. */
export async function isVouched(run: RunContext, ref: PullRequestRef, sha: string): Promise<boolean> {
	return ((await run.readRecord(`${pullRequestKey(ref)}/vouched`)) as string[] | null)?.includes(sha.toLowerCase()) === true;
}

/** The round of the Classifier runs on a head commit: 1, and one more for each rerun request. */
export async function classifierRound(run: RunContext, ref: PullRequestRef, headSha: string): Promise<number> {
	return (((await run.readRecord(roundKey(ref, headSha))) as string[] | null)?.length ?? 0) + 1;
}

/** Who resolved each Finding ID of the pull request with a Command. */
export async function readResolutions(run: RunContext, ref: PullRequestRef): Promise<FindingResolutions> {
	return ((await run.readRecord(resolutionsKey(ref))) ?? {}) as FindingResolutions;
}

/** The record of the Finding resolutions of a pull request: who resolved each Finding ID with a Command. */
function resolutionsKey(ref: PullRequestRef): string {
	return `${pullRequestKey(ref)}/finding-resolutions`;
}

/** The record that lists the rerun requests for a head commit; the round of its Classifier runs is one more. */
function roundKey(ref: PullRequestRef, headSha: string): string {
	return `${pullRequestKey(ref)}/classifier-reruns/${headSha.toLowerCase()}`;
}

// What an Approvals evaluation writes on the Forge: the "Open Ship Approvals" Check, Open Ship's own approving review,
// and the results comment. Every write first looks for what an earlier attempt wrote, so a Run that resumes after a
// restart writes nothing twice.
import { type Forge, type PullRequestRef, type RepoRef, shortSha, type SubmittedReview } from "../forge/forge.ts";
import { upsertMarkedComment } from "../forge/marked-comment.ts";
import { errorText, isTransientError } from "../shared/errors.ts";
import { approvalStandsResult, type CheckResult, type RefusedDismissal } from "./evaluate.ts";
import type { PolicyMode } from "./policy.ts";

export const APPROVALS_CHECK_NAME = "Open Ship Approvals";

const APPROVAL_MARKER = "<!-- open-ship-approval -->";
const RESULTS_MARKER = "<!-- open-ship-approvals-results -->";

/** What `reuse` keeps of Open Ship's own earlier approvals, and what to record once the approvals that stand are known. */
export interface KeptApprovals {
	/** Open Ship's earlier approvals (by review ID) that `reuse` keeps. */
	readonly keep: ReadonlySet<number>;
	/** Open Ship's earlier approvals to leave as they are while the keep waits on a Classifier. */
	readonly hold: ReadonlySet<number>;
	/** Called with the IDs of Open Ship's approvals that stand, before the results comment and the Check are written. */
	record(standing: readonly number[]): Promise<void>;
}

export function createApprovalsOutput(forge: Forge) {
	/**
	 * Write a result for the head commit of a pull request: Open Ship's approval (kept, posted or dismissed), the results
	 * comment and the Approvals Check, in that order. `reviews` are the reviews of the pull request now. In Enforce mode
	 * (`mode`), when GitHub refuses to dismiss an approval of Open Ship, the Check waits until that approval is gone.
	 * `kept`: what `reuse` keeps of Open Ship's earlier approvals.
	 */
	async function publish(
		ref: PullRequestRef,
		headSha: string,
		result: CheckResult,
		reviews: readonly SubmittedReview[],
		options: { readonly mode: PolicyMode; readonly kept?: KeptApprovals },
	): Promise<void> {
		const { kept, mode } = options;
		const { standing, refused } = await writeApproval(ref, headSha, result.approve, reviews, {
			...(kept && { keep: kept.keep, hold: kept.hold }),
			holdRefused: mode === "enforce",
		});
		await kept?.record(standing);
		const written = refused.length > 0 ? approvalStandsResult(refused, result) : result;
		await writeResults(ref, headSha, written);
		await writeCheck(ref, headSha, written);
	}

	/**
	 * Keep exactly one approval of Open Ship when the result approves: the one on the head commit, or an earlier one that
	 * `reuse` keeps (`keep`, by review ID). Leave the ones in `hold` as they are, and dismiss every other one. Returns the
	 * IDs of the approvals that stand, and the dismissals that GitHub refused. With `holdRefused`, a dismissal that GitHub
	 * refuses (an answer other than a transient error) is returned; without it, the error ends the evaluation.
	 */
	async function writeApproval(
		ref: PullRequestRef,
		headSha: string,
		approve: boolean,
		reviews: readonly SubmittedReview[],
		options: { readonly keep?: ReadonlySet<number>; readonly hold?: ReadonlySet<number>; readonly holdRefused?: boolean } = {},
	): Promise<{ standing: number[]; refused: RefusedDismissal[] }> {
		const { keep = new Set<number>(), hold = new Set<number>(), holdRefused = false } = options;
		const active = reviews.filter((r) => r.mine && r.state === "approved");
		const standing: number[] = [];
		const refused: RefusedDismissal[] = [];
		for (const review of active) {
			if ((approve && (review.commitId === headSha || keep.has(review.id))) || hold.has(review.id)) {
				standing.push(review.id);
				continue;
			}
			const message =
				review.commitId === headSha
					? "The Policy no longer lets Open Ship approve this pull request."
					: `A new commit was pushed. Open Ship approved ${shortSha(review.commitId)} only.`;
			try {
				await forge.dismissReview(ref, review.id, message);
			} catch (error) {
				if (!holdRefused || !refusedByForge(error)) throw error;
				refused.push({ reviewId: review.id, commitId: review.commitId, error: errorText(error) });
			}
		}
		if (approve && !active.some((r) => standing.includes(r.id) && (r.commitId === headSha || keep.has(r.id)))) {
			const posted = await forge.postApproval(ref, {
				commitId: headSha,
				body: `Open Ship approves ${shortSha(headSha)}: every Rule of the Policy that applies lets Open Ship approve, and every Seat is filled.\n\n${APPROVAL_MARKER}`,
			});
			standing.push(posted.id);
		}
		return { standing, refused };
	}

	/**
	 * Keep one results comment on a pull request whose Policy reads a Classifier: the Check title, each Classifier
	 * result and the Policy state. Each evaluation edits it in place. A pull request whose Policy reads no Classifier
	 * gets none, but a comment that exists is kept up to date.
	 */
	async function writeResults(ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void> {
		const body = [`**Open Ship Approvals** for ${shortSha(headSha)}: ${result.title}`, "", result.summary, "", RESULTS_MARKER].join("\n");
		const readsClassifiers = result.classifiers.size > 0 || result.advisory.size > 0;
		await upsertMarkedComment(forge, ref, RESULTS_MARKER, body, { create: readsClassifiers });
	}

	/** Create or update the Approvals Check of a pull request on its head commit. */
	async function writeCheck(ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void> {
		await upsertCheck(ref.repo, headSha, approvalsExternalId(ref, headSha), result);
	}

	/** Create the Approvals Check with this external ID on a commit, or update the one that an earlier write made. */
	async function upsertCheck(repo: RepoRef, headSha: string, externalId: string, result: CheckResult): Promise<void> {
		const output = { title: result.title, summary: result.summary };
		const existing = await forge.findCheck(repo, headSha, externalId);
		if (!existing) {
			await forge.createCheck(repo, {
				name: APPROVALS_CHECK_NAME,
				headSha,
				externalId,
				status: result.status,
				...(result.conclusion && { conclusion: result.conclusion }),
				output,
			});
			return;
		}
		await forge.updateCheck(repo, existing.id, {
			status: result.status,
			...(result.conclusion && { conclusion: result.conclusion }),
			output,
		});
	}

	return { publish, writeCheck, upsertCheck };
}

/** True when the Forge answered with an HTTP status that a second try does not change, as when it refuses a dismissal. */
function refusedByForge(error: unknown): boolean {
	const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
	return typeof status === "number" && !isTransientError(error);
}

/** The external ID of the Approvals Check on a head commit of a pull request. */
export function approvalsExternalId(ref: PullRequestRef, headSha: string): string {
	return `${ref.repo.owner}/${ref.repo.name}#${ref.number}/approvals/${headSha}`;
}

/** The external ID of the Merge queue stamp on a merge group commit. */
export function stampExternalId(repo: RepoRef, headSha: string): string {
	return `${repo.owner}/${repo.name}/merge-queue/${headSha}`;
}

// Withheld: when other open pull requests have the same head commit, one approval of that commit would count for each
// of them. Open Ship then does not evaluate the Policy and does not approve, until only one open pull request has that
// head commit.
import type { RunContext } from "../durable/durable.ts";
import type { Forge, PullRequestRef, SubmittedReview } from "../forge/forge.ts";
import type { ApprovalsRequest } from "./approvals.ts";
import { TITLES, withheldResult } from "./evaluate.ts";
import { approvalsExternalId, createApprovalsOutput } from "./outcome.ts";
import type { PolicyMode } from "./policy.ts";
import { pullRequestKey } from "./records.ts";

/**
 * What Withheld needs of the Governing Policies of a pull request: whether the Repo has a Policy, and the mode of the
 * Approvals Check. An answer of the Governing Policies module fits, so Withheld reads no Policy file itself.
 */
export type WithheldPolicies = { readonly kind: "none" } | { readonly mode: PolicyMode };

/** `evaluate`: start an Approvals Run for another pull request, as an event would. */
export function createWithheld(forge: Forge, evaluate?: (request: ApprovalsRequest) => Promise<unknown>) {
	const { publish } = createApprovalsOutput(forge);

	/**
	 * Withhold the pull request when other open pull requests have its head commit: write the Withheld result, evaluate
	 * again each other pull request that is not Withheld yet, and return `withheld`. In a Repo with no Policy, write
	 * nothing and return `no-policy`. Otherwise evaluate again the pull requests that were withheld with this one, and
	 * return `alone`. `governing`: the Governing Policies of the pull request, which the Run read before.
	 */
	async function withhold(
		ref: PullRequestRef,
		headSha: string,
		governing: WithheldPolicies,
		reviews: readonly SubmittedReview[],
		run: RunContext,
	): Promise<"withheld" | "no-policy" | "alone"> {
		const { repo } = ref;
		const sharing = (await forge.listOpenPullRequestsWithHead(repo, headSha)).filter((n) => n !== ref.number);
		if (sharing.length === 0) {
			await release(ref, run);
			return "alone";
		}
		if (!("mode" in governing)) return "no-policy";
		// In Enforce mode, a dismissal that GitHub refuses holds the Check, as it does after an evaluation.
		await publish(ref, headSha, withheldResult(sharing, headSha), reviews, { mode: governing.mode });
		await run.writeRecord(withheldKey(ref), { sha: headSha, with: sharing });
		// The other pull requests are withheld too; each one that is not yet is evaluated again.
		for (const other of sharing) {
			const check = await forge.findCheck(repo, headSha, approvalsExternalId({ repo, number: other }, headSha));
			if (check?.output?.title === TITLES.withheld()) continue;
			await evaluate?.({ repo, number: other, headSha, deliveryId: `${run.runName}/withheld/${other}` });
		}
		return "withheld";
	}

	/**
	 * Evaluate again each pull request that was withheld with this one, once this one no longer has that head commit
	 * open: it closed, or it got a new head commit.
	 */
	async function release(ref: PullRequestRef, run: RunContext): Promise<void> {
		const held = (await run.readRecord(withheldKey(ref))) as { sha: string; with: number[] } | null;
		if (!held) return;
		for (const other of held.with) {
			const pull = await forge.getPullRequest({ repo: ref.repo, number: other });
			if (!pull.open || pull.headSha !== held.sha) continue;
			await evaluate?.({ repo: ref.repo, number: other, headSha: held.sha, deliveryId: `${run.runName}/released/${other}` });
		}
		await run.writeRecord(withheldKey(ref), null);
	}

	return { withhold, release };
}

/** The record of the pull requests that were withheld with this one, and their head commit. */
function withheldKey(ref: PullRequestRef): string {
	return `${pullRequestKey(ref)}/withheld`;
}
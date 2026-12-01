// Withheld: when other open pull requests have the same head commit, one approval of that commit would count for each
// of them. Open Ship then does not evaluate the Policy and does not approve, until only one open pull request has that
// head commit.
import type { RunContext } from "../durable/durable.ts";
import type { Forge, PullRequestRef, SubmittedReview } from "../forge/forge.ts";
import type { ApprovalsRequest } from "./approvals.ts";
import { TITLES, withheldResult } from "./evaluate.ts";
import { approvalsExternalId, createApprovalsOutput } from "./outcome.ts";
import { createPolicyFiles, readPolicy } from "./policy-files.ts";
import type { PolicyFile } from "./policy.ts";
import { pullRequestKey } from "./records.ts";

/**
 * `evaluate`: start an Approvals Run for another pull request, as an event would. `defaultPolicy`: the Default Policy,
 * for a Repo with no root Policy file.
 */
export function createWithheld(forge: Forge, evaluate?: (request: ApprovalsRequest) => Promise<unknown>, defaultPolicy?: PolicyFile) {
	const { publish } = createApprovalsOutput(forge);
	const policyFiles = createPolicyFiles(forge, defaultPolicy);

	/**
	 * Withhold the pull request when other open pull requests have its head commit: write the Withheld result, evaluate
	 * again each other pull request that is not Withheld yet, and return `withheld`. In a Repo with no Policy, write
	 * nothing and return `no-policy`. Otherwise evaluate again the pull requests that were withheld with this one, and
	 * return `alone`.
	 */
	async function withhold(
		ref: PullRequestRef,
		headSha: string,
		defaultBranch: string,
		reviews: readonly SubmittedReview[],
		run: RunContext,
	): Promise<"withheld" | "no-policy" | "alone"> {
		const { repo } = ref;
		const sharing = (await forge.listOpenPullRequestsWithHead(repo, headSha)).filter((n) => n !== ref.number);
		if (sharing.length === 0) {
			await release(ref, run);
			return "alone";
		}
		const root = await readPolicy(forge, repo, defaultBranch, defaultPolicy);
		if (root === undefined) return "no-policy";
		// In Enforce mode, a dismissal that GitHub refuses holds the Check, as it does after an evaluation.
		const mode = await policyFiles.pullRequestMode(ref, defaultBranch, root);
		await publish(ref, headSha, withheldResult(sharing, headSha), reviews, { mode });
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

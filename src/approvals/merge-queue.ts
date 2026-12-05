// The Merge queue stamp: the Approvals Check that Open Ship posts on a merge queue commit, from the Approvals Checks of
// the pull requests in that commit. A Repo with no Policy gets no stamp. The `StampMergeGroup` saga
// (src/program/repo-runs.ts) posts it for each `merge_group` delivery.
import type { Forge, MergeGroupRef, PullRequestRef, RepoRef } from "../forge/forge.ts";
import { errorText } from "../shared/errors.ts";
import { mergeQueueStampResult, unfinishedResult } from "./evaluate.ts";
import { approvalsExternalId, createApprovalsOutput, stampExternalId } from "./outcome.ts";
import { type GoverningPoliciesModule, rootMode } from "./governing-policies.ts";

/** A `merge_group` event: GitHub asks for the checks of a merge queue commit. */
export interface MergeGroupRequest {
	readonly repo: RepoRef;
	readonly group: MergeGroupRef;
	readonly deliveryId: string;
}

export function createMergeQueueStamp(forge: Forge, governingPolicies: GoverningPoliciesModule) {
	const { modeAfterError, mode, rootPolicy } = governingPolicies;
	const { upsertCheck } = createApprovalsOutput(forge);

	return {
		/** Post the stamp on the merge group commit. A Forge error throws. */
		async stamp(repo: RepoRef, group: MergeGroupRef): Promise<void> {
			// A Repo with no Policy gets no Approvals Check, so its merge groups get no stamp either.
			const defaultBranch = await forge.getDefaultBranch(repo);
			const found = await rootPolicy(repo, defaultBranch);
			if (found === undefined) return;
			const numbers = await forge.listMergeGroupPullRequests(repo, group);
			// Each pull request counts in the mode of its own Approvals Check.
			const pulls = await Promise.all(
				numbers.map(async (number) => {
					const ref: PullRequestRef = { repo, number };
					const { headSha } = await forge.getPullRequest(ref);
					const check = await forge.findCheck(repo, headSha, approvalsExternalId(ref, headSha));
					return { number, headSha, check, mode: await mode(ref, defaultBranch, found) };
				}),
			);
			await upsertCheck(repo, group.headSha, stampExternalId(repo, group.headSha), mergeQueueStampResult(rootMode(found), pulls));
		},
		/** Post the stamp that did not finish because of `error`, in the mode of the pull requests of the merge group. */
		async fail(repo: RepoRef, group: MergeGroupRef, error: unknown): Promise<void> {
			const failedMode = await modeAfterError(repo, () => forge.listMergeGroupPullRequests(repo, group));
			await upsertCheck(repo, group.headSha, stampExternalId(repo, group.headSha), unfinishedResult(failedMode, errorText(error)));
		},
	};
}

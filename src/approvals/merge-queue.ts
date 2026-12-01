// The Merge queue stamp: the Approvals Check that Open Ship posts on a merge queue commit, from the Approvals Checks of
// the pull requests in that commit. A Repo with no Policy gets no stamp.
import { defineWorkflow, type DurableRuntime, type StartRunResult } from "../durable/durable.ts";
import type { Forge, MergeGroupRef, PullRequestRef, RepoRef } from "../forge/forge.ts";
import { errorText } from "../shared/errors.ts";
import { mergeQueueStampResult, unfinishedResult } from "./evaluate.ts";
import { approvalsExternalId, createApprovalsOutput, stampExternalId } from "./outcome.ts";
import { type PolicyFile, rawPolicyMode } from "./policy.ts";
import { createPolicyFiles, readPolicy } from "./policy-files.ts";

/** A `merge_group` event: GitHub asks for the checks of a merge queue commit. */
export interface MergeGroupRequest {
	readonly repo: RepoRef;
	readonly group: MergeGroupRef;
	readonly deliveryId: string;
}

type StampInput = { owner: string; repo: string; headSha: string; headRef: string; baseRef: string };

/**
 * `on`: whether Approvals is on (the default). With Approvals off, a stamp Run ends at once and writes nothing.
 * `defaultPolicy`: the Default Policy, for a Repo with no root Policy file.
 */
export function createMergeQueueStamp(forge: Forge, options: { readonly on?: boolean; readonly defaultPolicy?: PolicyFile } = {}) {
	const { modeAfterError, pullRequestMode } = createPolicyFiles(forge, options.defaultPolicy);
	const { upsertCheck } = createApprovalsOutput(forge);

	// The Merge queue stamp: the Approvals Check on a merge group commit, from the Approvals Checks of its pull requests.
	const stampWorkflow = defineWorkflow<StampInput, null>({
		name: "openship.merge-queue-stamp",
		version: 1,
		start: "stamp",
		initial: () => null,
		steps: {
			async stamp(input) {
				if (options.on === false) return { done: true };
				await stampMergeGroup(input);
				return { done: true };
			},
		},
		async fail(input, _state, _run, error) {
			const repo: RepoRef = { owner: input.owner, name: input.repo };
			const group: MergeGroupRef = { headSha: input.headSha, headRef: input.headRef, baseRef: input.baseRef };
			const mode = await modeAfterError(repo, async (defaultBranch, root) => {
				const numbers = await forge.listMergeGroupPullRequests(repo, group);
				return Promise.all(numbers.map((number) => pullRequestMode({ repo, number }, defaultBranch, root)));
			});
			await upsertCheck(repo, input.headSha, stampExternalId(repo, input.headSha), unfinishedResult(mode, errorText(error)));
		},
	});

	async function stampMergeGroup(input: StampInput): Promise<void> {
		const repo: RepoRef = { owner: input.owner, name: input.repo };
		// A Repo with no Policy gets no Approvals Check, so its merge groups get no stamp either.
		const defaultBranch = await forge.getDefaultBranch(repo);
		const found = await readPolicy(forge, repo, defaultBranch, options.defaultPolicy);
		if (found === undefined) return;
		const group: MergeGroupRef = { headSha: input.headSha, headRef: input.headRef, baseRef: input.baseRef };
		const numbers = await forge.listMergeGroupPullRequests(repo, group);
		// Each pull request counts in the mode of its own Approvals Check.
		const pulls = await Promise.all(
			numbers.map(async (number) => {
				const ref: PullRequestRef = { repo, number };
				const { headSha } = await forge.getPullRequest(ref);
				const check = await forge.findCheck(repo, headSha, approvalsExternalId(ref, headSha));
				return { number, headSha, check, mode: await pullRequestMode(ref, defaultBranch, found) };
			}),
		);
		await upsertCheck(repo, input.headSha, stampExternalId(repo, input.headSha), mergeQueueStampResult(rawPolicyMode(found.text), pulls));
	}

	return {
		workflow: stampWorkflow,
	/** Post the Merge queue stamp on a merge group commit. A redelivered event starts nothing. */
	start(runtime: DurableRuntime, request: MergeGroupRequest): Promise<StartRunResult> {
		const { repo, group } = request;
		return runtime.startRun(stampWorkflow, {
			name: `${stampExternalId(repo, group.headSha)}/${request.deliveryId}`,
			requestId: `${request.deliveryId}/merge-queue-stamp`,
			input: { owner: repo.owner, repo: repo.name, headSha: group.headSha, headRef: group.headRef, baseRef: group.baseRef },
		});
	},
	};
}

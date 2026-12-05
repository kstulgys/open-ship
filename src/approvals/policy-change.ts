// The Policy change Run. A push to the default branch that adds, changes or removes a Policy file or a Classifier
// definition starts one for the Repo (the `PolicyChange` saga). It sets the Approvals Check of each open pull request
// to wait, so that no pull request merges on a result of the old Policy, and then evaluates the pull requests again,
// one at a time. Each write goes through the evaluation queue of its pull request, so it never comes between an
// evaluation and the result that it writes. A Classifier answer counts again only for the same head commit and the same
// definition, because a Classifier run is named by both. When the push removed the root Policy, the Default Policy
// takes its place. With no Default Policy, each Approvals Check from before completes neutral.
import type { Forge, PullRequestRef, RepoRef } from "../forge/forge.ts";
import { noPolicyResult, policyChangedResult, type CheckResult } from "./evaluate.ts";
import { approvalsExternalId } from "./outcome.ts";
import { CLASSIFIERS_DIR } from "./classifiers.ts";
import type { GoverningPoliciesModule } from "./governing-policies.ts";
import { policyFolder } from "./policy.ts";
import type { ApprovalsRun } from "./records.ts";

export interface PolicyChangeRequest {
	readonly repo: RepoRef;
	readonly deliveryId: string;
}

/** What the Policy change Run works on: the default branch, whether it has a root Policy, and the open pull requests. */
export interface PolicyChangeListing {
	readonly branch: string;
	readonly rooted: boolean;
	readonly pulls: readonly { readonly number: number; readonly headSha: string }[];
}

/** Whether a change to `path` on the default branch changes the Policy: a Policy file at any depth, or a Classifier definition. */
export function changesPolicy(path: string): boolean {
	return policyFolder(path) !== undefined || path.startsWith(`${CLASSIFIERS_DIR}/`);
}

export function createPolicyChange(
	forge: Forge,
	governingPolicies: GoverningPoliciesModule,
	deps: {
		/** Evaluate the Policy for a head commit of a pull request, and write the result, as an Approvals evaluation does. */
		evaluate(ref: PullRequestRef, headSha: string, run: ApprovalsRun): Promise<void>;
		/** Write the result of an evaluation that failed, as an Approvals evaluation does. */
		failed(ref: PullRequestRef, headSha: string, error: unknown): Promise<void>;
		/** Create or update the Approvals Check of a pull request on its head commit. */
		writeCheck(ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void>;
	},
) {
	return {
		/** The default branch, whether it has a root Policy, and the open pull requests of the Repo, oldest first. */
		async list(repo: RepoRef): Promise<PolicyChangeListing> {
			const branch = await forge.getDefaultBranch(repo);
			const pulls = (await forge.listOpenPullRequests(repo)).map((p) => ({ number: p.number, headSha: p.headSha }));
			return { branch, rooted: (await governingPolicies.rootPolicy(repo, branch)) !== undefined, pulls };
		},
		/** Set the Approvals Check of the pull request to wait for the new Policy. */
		wait: (ref: PullRequestRef, headSha: string, branch: string) => deps.writeCheck(ref, headSha, policyChangedResult(branch)),
		/**
		 * Evaluate the pull request again. With no root Policy, only a pull request that has an Approvals Check gets a
		 * result: a Repo with no Policy gets no Check. One pull request that cannot be evaluated does not stop the others.
		 */
		async evaluate(ref: PullRequestRef, headSha: string, branch: string, run: ApprovalsRun): Promise<void> {
			if ((await governingPolicies.rootPolicy(ref.repo, branch)) === undefined) {
				if (await forge.findCheck(ref.repo, headSha, approvalsExternalId(ref, headSha))) await deps.writeCheck(ref, headSha, noPolicyResult(branch));
				return;
			}
			try {
				await deps.evaluate(ref, headSha, run);
			} catch (error) {
				await deps.failed(ref, headSha, error);
			}
		},
	};
}

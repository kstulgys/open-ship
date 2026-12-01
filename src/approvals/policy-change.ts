// The Policy change Run. A push to the default branch that adds, changes or removes a Policy file or a Classifier
// definition starts one for the Repo. It sets the Approvals Check of each open pull request to wait, so that no pull
// request merges on a result of the old Policy, and then evaluates the pull requests again, one at a time. Each
// evaluation is one step, so a restart goes on with the next pull request. A Classifier answer counts again only for
// the same head commit and the same definition, because a Classifier run is named by both. When the push removed the
// root Policy, the Default Policy takes its place. With no Default Policy, each Approvals Check from before completes
// neutral.
import { defineWorkflow, type DurableRuntime, type Json, type RunContext, type StartRunResult } from "../durable/durable.ts";
import type { Forge, OpenPullRequest, PullRequestRef, RepoRef } from "../forge/forge.ts";
import { noPolicyResult, policyChangedResult, type CheckResult } from "./evaluate.ts";
import { approvalsExternalId } from "./outcome.ts";
import { CLASSIFIERS_DIR } from "./classifiers.ts";
import { readPolicy } from "./policy-files.ts";
import { type PolicyFile, policyFolder } from "./policy.ts";

type PolicyChangeInput = { owner: string; repo: string };
type PolicyChangeState = { branch: string; pulls: { number: number; headSha: string }[]; next: number } | null;

export interface PolicyChangeRequest {
	readonly repo: RepoRef;
	readonly deliveryId: string;
}

/** Whether a change to `path` on the default branch changes the Policy: a Policy file at any depth, or a Classifier definition. */
export function changesPolicy(path: string): boolean {
	return policyFolder(path) !== undefined || path.startsWith(`${CLASSIFIERS_DIR}/`);
}

export function createPolicyChange(
	forge: Forge,
	deps: {
		/** Whether Approvals is on. With `agents.approvals: off`, a Policy change Run ends at once and writes nothing. */
		readonly on: boolean;
		/** The Default Policy, for a Repo with no root Policy file. */
		readonly defaultPolicy?: PolicyFile;
		/** Evaluate the Policy for a head commit of a pull request, and write the result, as an Approvals Run does. */
		evaluate(ref: PullRequestRef, headSha: string, run: RunContext): Promise<void>;
		/** Write the result of an evaluation that failed, as an Approvals Run does. */
		failed(ref: PullRequestRef, headSha: string, error: unknown): Promise<void>;
		/** Create or update the Approvals Check of a pull request on its head commit. */
		writeCheck(ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void>;
	},
) {
	const workflow = defineWorkflow<PolicyChangeInput, PolicyChangeState>({
		name: "openship.policy-change",
		version: 1,
		start: "list",
		initial: () => null,
		steps: {
			async list(input) {
				if (!deps.on) return { done: true };
				const repo: RepoRef = { owner: input.owner, name: input.repo };
				const branch = await forge.getDefaultBranch(repo);
				const pulls: OpenPullRequest[] = [...(await forge.listOpenPullRequests(repo))];
				// With no root Policy, nothing is evaluated: the next step completes each Check from before.
				if ((await readPolicy(forge, repo, branch, deps.defaultPolicy)) !== undefined) {
					for (const pull of pulls) await deps.writeCheck({ repo, number: pull.number }, pull.headSha, policyChangedResult(branch));
				}
				return { next: "evaluate", state: { branch, pulls: pulls.map((p) => ({ number: p.number, headSha: p.headSha })), next: 0 } };
			},
			async evaluate(input, state, run) {
				const pull = state?.pulls[state.next];
				if (!state || !pull) return { done: true };
				const repo: RepoRef = { owner: input.owner, name: input.repo };
				const ref: PullRequestRef = { repo, number: pull.number };
				if ((await readPolicy(forge, repo, state.branch, deps.defaultPolicy)) === undefined) {
					// Only a pull request that has an Approvals Check gets a result: a Repo with no Policy gets no Check.
					if (await forge.findCheck(repo, pull.headSha, approvalsExternalId(ref, pull.headSha))) {
						await deps.writeCheck(ref, pull.headSha, noPolicyResult(state.branch));
					}
				} else {
					// One pull request that cannot be evaluated does not stop the others.
					try {
						await deps.evaluate(ref, pull.headSha, run);
					} catch (error) {
						await deps.failed(ref, pull.headSha, error);
					}
				}
				return { next: "evaluate", state: { ...state, next: state.next + 1 } };
			},
		},
	});

	return {
		workflow,
		/** Start the Policy change Run of a push. A redelivered push starts nothing. */
		start(runtime: DurableRuntime, request: PolicyChangeRequest): Promise<StartRunResult> {
			const { repo } = request;
			return runtime.startRun(workflow, {
				name: `${repo.owner}/${repo.name}/policy-change/${request.deliveryId}`,
				requestId: `${request.deliveryId}/policy-change`,
				input: { owner: repo.owner, repo: repo.name } satisfies PolicyChangeInput & Json,
			});
		},
	};
}

// The Steward: it fixes a pull request in a Sandbox and asks the Instance to push. In this version a Steward session
// fixes the failing checks of one head commit, then ends. Waiting across events arrives in a later ticket.
import type { DurableRuntime } from "../durable/durable.ts";
import { canWrite, type Forge, type PullRequest, type PullRequestRef, repoFullName } from "../forge/forge.ts";

export interface StewardRequest {
	readonly pr: PullRequestRef;
	/** The webhook delivery that asked for the session. */
	readonly deliveryId: string;
}

export type StewardRequestResult = "started" | "refused" | "duplicate-request" | "run-exists";

export interface StewardEngine {
	/** Start a Steward session on a pull request, or post a tip comment that says why the Steward will not work on it. */
	request(runtime: DurableRuntime, request: StewardRequest): Promise<StewardRequestResult>;
}

export function createStewardEngine(options: { readonly forge: Forge }): StewardEngine {
	const { forge } = options;
	return {
		async request(runtime, request) {
			const pull = await forge.getPullRequest(request.pr);
			const refusal = await refusalOf(forge, request.pr, pull);
			if (refusal !== undefined) {
				if (!(await runtime.claimRequest(request.deliveryId))) return "duplicate-request";
				await forge.postComment(request.pr, refusal);
				return "refused";
			}
			return "started";
		},
	};
}

/**
 * Why the Steward must not work on a pull request, as a tip comment; `undefined` when it may. The Steward pushes code,
 * so it refuses pull requests where outside text could steer it: forks, pull requests that bots open, and authors
 * without write access.
 */
async function refusalOf(forge: Forge, ref: PullRequestRef, pull: PullRequest): Promise<string | undefined> {
	const lead = "**Open Ship Steward** will not work on this pull request:";
	if (pull.headRepo.toLowerCase() !== repoFullName(ref.repo).toLowerCase()) {
		return `${lead} it comes from a fork. The Steward pushes only to branches in this repository. Push the fix by hand, or open the pull request from a branch here.`;
	}
	if (pull.authorIsBot) {
		return `${lead} a bot opened it. The Steward works only on pull requests that people open.`;
	}
	if (!canWrite(await forge.getPermission(ref.repo, pull.author))) {
		return `${lead} its author (\`${pull.author}\`) does not have write access to this repository.`;
	}
	return undefined;
}

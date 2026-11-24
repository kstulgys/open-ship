import { sign } from "@octokit/webhooks-methods";
import type { FakePullRequest } from "./fake-forge.ts";

/** A GitHub-shaped `pull_request` webhook payload for a pull request held by the fake Forge. */
export function pullRequestPayload(action: string, pr: FakePullRequest): Record<string, unknown> {
	const [owner, name] = pr.repo.split("/") as [string, string];
	const repository = { id: 1000, name, full_name: pr.repo, owner: { login: owner, type: "Organization" }, private: true };
	return {
		action,
		number: pr.number,
		pull_request: {
			number: pr.number,
			title: pr.title,
			body: pr.body,
			draft: pr.draft,
			state: "open",
			user: { login: pr.author, type: "User" },
			head: { ref: pr.headRef, sha: pr.headSha, repo: repository },
			base: { ref: pr.baseRef, sha: pr.baseSha, repo: repository },
		},
		repository,
		installation: { id: 42 },
		sender: { login: pr.author, type: "User" },
	};
}

export async function signPayload(secret: string, body: string): Promise<string> {
	return sign(secret, body);
}

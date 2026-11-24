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
			head: {
				ref: pr.headRef,
				sha: pr.headSha,
				repo: pr.fork ? { ...repository, id: 2000, full_name: `${pr.author}/${name}`, owner: { login: pr.author, type: "User" } } : repository,
			},
			base: { ref: pr.baseRef, sha: pr.baseSha, repo: repository },
		},
		repository,
		installation: { id: 42 },
		sender: { login: pr.author, type: "User" },
	};
}

export interface CommentOptions {
	readonly author?: string;
	/** The author is a bot account. */
	readonly bot?: boolean;
}

let commentIds = 50_000;

/** A GitHub-shaped `issue_comment` webhook payload: a new top-level comment on a pull request. */
export function issueCommentPayload(pr: FakePullRequest, body: string, options: CommentOptions = {}): Record<string, unknown> {
	const [owner, name] = pr.repo.split("/") as [string, string];
	const repository = { id: 1000, name, full_name: pr.repo, owner: { login: owner, type: "Organization" }, private: true };
	const user = { login: options.author ?? pr.author, type: options.bot ? "Bot" : "User" };
	return {
		action: "created",
		issue: {
			number: pr.number,
			title: pr.title,
			state: "open",
			user: { login: pr.author, type: "User" },
			pull_request: { url: `https://api.github.com/repos/${pr.repo}/pulls/${pr.number}` },
		},
		comment: { id: ++commentIds, body, user },
		repository,
		installation: { id: 42 },
		sender: user,
	};
}

export async function signPayload(secret: string, body: string): Promise<string> {
	return sign(secret, body);
}

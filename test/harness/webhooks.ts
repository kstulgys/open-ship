import { sign } from "@octokit/webhooks-methods";
import type { FakePullRequest } from "./fake-forge.ts";

/** A GitHub-shaped `pull_request` webhook payload for a pull request held by the fake Forge. */
export function pullRequestPayload(action: string, pr: FakePullRequest): Record<string, unknown> {
	const [owner, name] = pr.repo.split("/") as [string, string];
	const repository = { id: 1000, name, full_name: pr.repo, owner: { login: owner, type: "Organization" }, private: true };
	const [headOwner, headName] = pr.headRepo.split("/") as [string, string];
	const headRepository =
		pr.headRepo === pr.repo
			? repository
			: { id: 2000, name: headName, full_name: pr.headRepo, owner: { login: headOwner, type: "User" }, fork: true };
	return {
		action,
		number: pr.number,
		pull_request: {
			number: pr.number,
			title: pr.title,
			body: pr.body,
			draft: pr.draft,
			state: pr.open === false ? "closed" : "open",
			user: { login: pr.author, type: pr.authorType },
			head: { ref: pr.headRef, sha: pr.headSha, repo: headRepository },
			base: { ref: pr.baseRef, sha: pr.baseSha, repo: repository },
		},
		repository,
		installation: { id: 42 },
		sender: { login: pr.author, type: pr.authorType },
	};
}

/** A GitHub-shaped `issue_comment` webhook payload for a new top-level comment on a pull request. */
export function issueCommentPayload(
	pr: FakePullRequest,
	body: string,
	commenter: { readonly login: string; readonly type: "User" | "Bot" },
	commentId: number,
): Record<string, unknown> {
	const [owner, name] = pr.repo.split("/") as [string, string];
	const repository = { id: 1000, name, full_name: pr.repo, owner: { login: owner, type: "Organization" }, private: true };
	const user = { login: commenter.login, type: commenter.type };
	return {
		action: "created",
		issue: {
			number: pr.number,
			title: pr.title,
			state: "open",
			user: { login: pr.author, type: pr.authorType },
			pull_request: { url: `https://api.github.com/repos/${pr.repo}/pulls/${pr.number}` },
		},
		comment: { id: commentId, body, user, author_association: "MEMBER" },
		repository,
		installation: { id: 42 },
		sender: user,
	};
}

/** A GitHub-shaped `pull_request` webhook payload for a label change, sent by `sender`. */
export function labelPayload(
	action: "labeled" | "unlabeled",
	pr: FakePullRequest,
	label: string,
	sender: { readonly login: string; readonly type: "User" | "Bot" },
): Record<string, unknown> {
	return { ...pullRequestPayload(action, pr), label: { id: 77, name: label }, sender };
}

/** A GitHub-shaped `check_run` webhook payload for a check on the head commit of a pull request. */
export function checkRunPayload(
	pr: FakePullRequest,
	check: { readonly name: string; readonly conclusion: string; readonly action?: string },
): Record<string, unknown> {
	const [owner, name] = pr.repo.split("/") as [string, string];
	const repository = { id: 1000, name, full_name: pr.repo, owner: { login: owner, type: "Organization" }, private: true };
	return {
		action: check.action ?? "completed",
		check_run: {
			id: 5000 + pr.number,
			name: check.name,
			head_sha: pr.headSha,
			status: "completed",
			conclusion: check.conclusion,
			pull_requests:
				pr.headRepo === pr.repo
					? [{ number: pr.number, head: { ref: pr.headRef, sha: pr.headSha }, base: { ref: pr.baseRef, sha: pr.baseSha } }]
					: [],
		},
		repository,
		installation: { id: 42 },
		sender: { login: "github-actions[bot]", type: "Bot" },
	};
}

/** A GitHub-shaped `pull_request_review` webhook payload. */
export function pullRequestReviewPayload(
	action: "submitted" | "dismissed",
	pr: FakePullRequest,
	review: { readonly id: number; readonly author: string; readonly authorType: "User" | "Bot"; readonly state: string; readonly commitId: string },
): Record<string, unknown> {
	const { pull_request, repository } = pullRequestPayload("opened", pr) as { pull_request: unknown; repository: unknown };
	const user = { login: review.author, type: review.authorType };
	return {
		action,
		review: { id: review.id, user, state: review.state, commit_id: review.commitId, body: "" },
		pull_request,
		repository,
		installation: { id: 42 },
		sender: user,
	};
}

export async function signPayload(secret: string, body: string): Promise<string> {
	return sign(secret, body);
}
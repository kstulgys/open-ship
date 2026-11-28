import { sign } from "@octokit/webhooks-methods";
import type { FakeCheck, FakeMergeGroup, FakePullRequest, FakeReviewComment } from "./fake-forge.ts";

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
	action: "created" | "edited" | "deleted" = "created",
	previousBody?: string,
): Record<string, unknown> {
	const [owner, name] = pr.repo.split("/") as [string, string];
	const repository = { id: 1000, name, full_name: pr.repo, owner: { login: owner, type: "Organization" }, private: true };
	const user = { login: commenter.login, type: commenter.type };
	return {
		action,
		...(action === "edited" && { changes: { body: { from: previousBody ?? "" } } }),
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

/**
 * A GitHub-shaped `check_run` webhook payload with the action `rerequested`: `sender` clicked the re-run button on a
 * check that the Instance wrote on the head commit of a pull request.
 */
export function checkRunRerequestedPayload(
	pr: FakePullRequest,
	check: FakeCheck,
	sender: { readonly login: string; readonly type: "User" | "Bot" },
): Record<string, unknown> {
	const payload = checkRunPayload(pr, { name: check.name, conclusion: check.conclusion ?? "neutral", action: "rerequested" });
	const run = payload.check_run as Record<string, unknown>;
	return {
		...payload,
		check_run: { ...run, id: check.id, head_sha: check.headSha, external_id: check.externalId ?? "", status: check.status },
		sender,
	};
}

/**
 * A GitHub-shaped `check_suite` webhook payload with the action `rerequested`: `sender` clicked "Re-run all checks" on
 * the check suite of the Instance's GitHub App on a commit of a pull request. GitHub lists no pull request of a fork.
 */
export function checkSuiteRerequestedPayload(
	pr: FakePullRequest,
	suite: { readonly id: number; readonly headSha: string },
	sender: { readonly login: string; readonly type: "User" | "Bot" },
): Record<string, unknown> {
	const { check_run: run, ...rest } = checkRunPayload(pr, { name: "", conclusion: "neutral", action: "rerequested" });
	return {
		...rest,
		check_suite: {
			id: suite.id,
			head_branch: pr.headRef,
			head_sha: suite.headSha,
			status: "completed",
			conclusion: "neutral",
			pull_requests: (run as { pull_requests: unknown[] }).pull_requests,
			app: { id: 1, slug: "open-ship" },
		},
		sender,
	};
}

/** A GitHub-shaped `pull_request_review_comment` webhook payload for a new review comment. */
export function reviewCommentPayload(pr: FakePullRequest, comment: FakeReviewComment): Record<string, unknown> {
	const base = pullRequestPayload("created", pr);
	const user = { login: comment.author, type: comment.authorType };
	return {
		action: "created",
		comment: {
			id: comment.id,
			pull_request_review_id: comment.id + 100_000,
			body: comment.body,
			path: comment.path,
			line: comment.line,
			original_line: comment.line,
			side: "RIGHT",
			commit_id: pr.headSha,
			...(comment.inReplyTo !== undefined && { in_reply_to_id: comment.inReplyTo }),
			user,
			author_association: "MEMBER",
		},
		pull_request: base.pull_request,
		repository: base.repository,
		installation: { id: 42 },
		sender: user,
	};
}

/** A GitHub-shaped `pull_request_review` webhook payload. */
export function pullRequestReviewPayload(
	action: "submitted" | "dismissed",
	pr: FakePullRequest,
	review: {
		readonly id: number;
		readonly author: string;
		readonly authorType: "User" | "Bot";
		readonly state: string;
		readonly commitId: string;
		readonly body?: string;
	},
): Record<string, unknown> {
	const { pull_request, repository } = pullRequestPayload("opened", pr) as { pull_request: unknown; repository: unknown };
	const user = { login: review.author, type: review.authorType };
	return {
		action,
		review: { id: review.id, user, state: review.state, commit_id: review.commitId, body: review.body ?? "" },
		pull_request,
		repository,
		installation: { id: 42 },
		sender: user,
	};
}

/** One commit of a `push` webhook payload, with the paths it adds, changes and removes. */
export interface PushedCommit {
	readonly id: string;
	readonly added: readonly string[];
	readonly modified: readonly string[];
	readonly removed: readonly string[];
}

/** A GitHub-shaped `push` webhook payload: `branch` moved from `before` to `after` with `commits`. */
export function pushPayload(repo: string, branch: string, before: string, after: string, commits: readonly PushedCommit[] = []): Record<string, unknown> {
	const person = { name: "Developer", email: "dev@example.com", username: "developer" };
	const commitPayloads = commits.map((c) => ({
		id: c.id,
		tree_id: "f".repeat(40),
		distinct: true,
		message: "Change files",
		timestamp: "2026-11-28T12:00:00Z",
		url: `https://github.com/${repo}/commit/${c.id}`,
		author: person,
		committer: person,
		added: c.added,
		removed: c.removed,
		modified: c.modified,
	}));
	const [owner, name] = repo.split("/") as [string, string];
	const repository = { id: 1000, name, full_name: repo, owner: { login: owner, name: owner, type: "Organization" }, private: true };
	return {
		ref: `refs/heads/${branch}`,
		before,
		after,
		created: false,
		deleted: false,
		forced: false,
		repository,
		installation: { id: 42 },
		pusher: { name: "developer" },
		sender: { login: "developer", type: "User" },
		commits: commitPayloads,
		head_commit: commitPayloads.at(-1) ?? null,
	};
}

/** A GitHub-shaped `merge_group` webhook payload: GitHub asks for the checks of a merge queue commit. */
export function mergeGroupPayload(group: FakeMergeGroup, action = "checks_requested"): Record<string, unknown> {
	const [owner, name] = group.repo.split("/") as [string, string];
	const repository = { id: 1000, name, full_name: group.repo, owner: { login: owner, type: "Organization" }, private: true };
	const merger = { name: "Merge Queue", email: "merge-queue@example.com" };
	return {
		action,
		merge_group: {
			head_sha: group.headSha,
			head_ref: `refs/heads/${group.headRef}`,
			base_sha: group.baseSha,
			base_ref: `refs/heads/${group.baseRef}`,
			head_commit: {
				id: group.headSha,
				tree_id: "f".repeat(40),
				message: group.pullRequests.map((n) => `Merge pull request #${n}`).join("\n"),
				timestamp: "2026-11-27T12:00:00Z",
				author: merger,
				committer: merger,
			},
		},
		repository,
		organization: { login: owner },
		installation: { id: 42 },
		sender: { login: "maintainer", type: "User" },
	};
}

export async function signPayload(secret: string, body: string): Promise<string> {
	return sign(secret, body);
}

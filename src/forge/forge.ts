// The Forge module is the only module that talks to the git host (GitHub in v1).
// Every other module uses this interface. Tests use an in-memory fake with the same interface.
import type { PullRequestInfo } from "./webhooks.ts";

export interface RepoRef {
	readonly owner: string;
	readonly name: string;
}

export interface PullRequestRef {
	readonly repo: RepoRef;
	readonly number: number;
}

export function repoFullName(repo: RepoRef): string {
	return `${repo.owner}/${repo.name}`;
}

export type CheckStatus = "queued" | "in_progress" | "completed";
export type CheckConclusion = "neutral" | "success" | "failure" | "cancelled" | "skipped" | "action_required";

export interface CheckOutput {
	readonly title: string;
	readonly summary: string;
	readonly text?: string;
}

export interface CheckRun {
	readonly id: number;
	readonly name: string;
	readonly headSha: string;
	readonly externalId: string | undefined;
	readonly status: CheckStatus;
	readonly conclusion: CheckConclusion | undefined;
	readonly output: CheckOutput | undefined;
}

export interface CreateCheck {
	readonly name: string;
	readonly headSha: string;
	readonly externalId: string;
	readonly status: CheckStatus;
	readonly conclusion?: CheckConclusion;
	readonly output?: CheckOutput;
}

export interface UpdateCheck {
	readonly status?: CheckStatus;
	readonly conclusion?: CheckConclusion;
	readonly output?: CheckOutput;
}

/** One inline comment of a review, on a line of the new side of the diff. */
export interface ReviewComment {
	readonly path: string;
	readonly line: number;
	readonly body: string;
}

export interface PostReview {
	readonly commitId: string;
	readonly body: string;
	readonly comments: readonly ReviewComment[];
}

export interface PostedReview {
	readonly id: number;
	readonly body: string;
}

/** A Repo permission level of one user, as GitHub names it. */
export type RepoPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/** True for the levels that may push: admin, maintain and write. */
export function canWrite(permission: RepoPermission): boolean {
	return permission === "admin" || permission === "maintain" || permission === "write";
}

/** A top-level pull request comment (an issue comment). */
export interface IssueComment {
	readonly id: number;
	readonly author: string;
	readonly body: string;
}

/** A pull request as the Forge reports it now. */
export interface PullRequestDetails extends PullRequestInfo {
	readonly open: boolean;
}

export interface Forge {
	/** The unified diff of a pull request, base to head. */
	getPullRequestDiff(pr: PullRequestRef): Promise<string>;
	/** Write every file of one commit into the empty folder `destination`. */
	downloadCommit(repo: RepoRef, sha: string, destination: string): Promise<void>;
	/** The check run on a head commit with this external ID, if one exists. */
	findCheck(repo: RepoRef, headSha: string, externalId: string): Promise<CheckRun | undefined>;
	createCheck(repo: RepoRef, check: CreateCheck): Promise<CheckRun>;
	updateCheck(repo: RepoRef, checkId: number, change: UpdateCheck): Promise<CheckRun>;
	listReviews(pr: PullRequestRef): Promise<readonly PostedReview[]>;
	/** Post a review that only comments (it never approves or requests changes). */
	postReview(pr: PullRequestRef, review: PostReview): Promise<PostedReview>;
	/** The text of a file at a ref (branch, tag or commit), or `undefined` when the file does not exist. */
	readFile(repo: RepoRef, path: string, ref: string): Promise<string | undefined>;
	getPullRequest(pr: PullRequestRef): Promise<PullRequestDetails>;
	/** The permission level of a user on a Repo; `none` for a user who is not a collaborator. */
	getPermission(repo: RepoRef, login: string): Promise<RepoPermission>;
	/** Top-level comments on a pull request, oldest first. */
	listComments(pr: PullRequestRef): Promise<readonly IssueComment[]>;
	postComment(pr: PullRequestRef, body: string): Promise<IssueComment>;
	editComment(repo: RepoRef, commentId: number, body: string): Promise<IssueComment>;
}

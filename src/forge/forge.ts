// The Forge module is the only module that talks to the git host (GitHub in v1).
// Every other module uses this interface. Tests use an in-memory fake with the same interface.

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

/** The pull request that a Run input names with `owner`, `repo` and `number`. */
export function prOf(input: { readonly owner: string; readonly repo: string; readonly number: number }): PullRequestRef {
	return { repo: { owner: input.owner, name: input.repo }, number: input.number };
}

/** The first 7 characters of a commit SHA, as people read it in a comment or a Check. */
export function shortSha(sha: string): string {
	return sha.slice(0, 7);
}

/** A merge queue commit that GitHub asks checks for: the base branch with the changes of each pull request in the group. */
export interface MergeGroupRef {
	readonly headSha: string;
	/** The temporary branch, such as `gh-readonly-queue/main/pr-12-<base sha>`. */
	readonly headRef: string;
	/** The branch that the merge queue merges into. */
	readonly baseRef: string;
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

/** The state of a review that a person or a bot submitted on a pull request. */
export type SubmittedReviewState = "approved" | "changes_requested" | "commented" | "dismissed";

/** A review as the Forge lists it, with who wrote it and what it decided. */
export interface SubmittedReview {
	readonly id: number;
	readonly author: string;
	readonly authorIsBot: boolean;
	/** This Instance's GitHub App wrote the review. */
	readonly mine: boolean;
	readonly state: SubmittedReviewState;
	/** The commit the review was submitted on. */
	readonly commitId: string;
	readonly body: string;
	/** When the review was submitted (ISO 8601), for `max_age`. */
	readonly submittedAt?: string;
}

export interface PostApproval {
	readonly commitId: string;
	readonly body: string;
}

/** A reaction that Open Ship puts on a comment: `eyes` when it takes a Command, `confused` when it refuses one. */
export type CommentReaction = "eyes" | "confused";

export type Permission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/** The login of the person who opened a pull request; `undefined` when a bot opened it, so no Member pays for its Runs. */
export function openerOf(pr: { readonly author: string; readonly authorIsBot: boolean }): string | undefined {
	return pr.authorIsBot ? undefined : pr.author;
}

/** True for a permission that may push to the Repo. */
export function canWrite(permission: Permission): boolean {
	return permission === "admin" || permission === "maintain" || permission === "write";
}

/** A pull request as the Forge reports it now. */
export interface PullRequest {
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly draft: boolean;
	readonly open: boolean;
	/** The pull request was merged. A merged pull request is not open. `undefined` when the Forge did not say. */
	readonly merged?: boolean;
	readonly author: string;
	/** The account that opened the pull request is a bot (a GitHub App or a bot user). */
	readonly authorIsBot: boolean;
	readonly headRef: string;
	readonly headSha: string;
	/** The head branch is not in the Repo: it is in another repository, or in a fork that is gone. */
	readonly fork: boolean;
	readonly baseRef: string;
	readonly baseSha: string;
	/**
	 * Whether the head merges into the base branch with no conflict: `false` for a conflict, `null` while the Forge
	 * still computes it, `undefined` when the Forge did not say.
	 */
	readonly mergeable?: boolean | null;
	/** How many files the pull request changes, as the Forge counts them. */
	readonly changedFiles: number;
	/** How many commits the pull request has, as the Forge counts them. */
	readonly commits: number;
}

/** A check on a head commit that ended in failure, with the end of its log. */
export interface CheckFailure {
	readonly name: string;
	readonly summary: string;
	readonly log: string;
	/** The CI job that ran the check, when the Forge can run it again (a GitHub Actions job); see `rerunJob`. */
	readonly jobId?: number;
}

/** One comment of a review thread. */
export interface ReviewThreadComment {
	/** The Forge's ID of the comment (a REST ID on GitHub), when the Forge gives it. */
	readonly id?: number;
	readonly author: string;
	readonly body: string;
	/** This Instance's GitHub App wrote the comment. */
	readonly mine: boolean;
}

/** An inline review comment and its replies. */
export interface ReviewThread {
	/** The Forge's ID of the thread (a GraphQL node ID on GitHub). */
	readonly id: string;
	readonly path: string;
	/** The line on the new side of the diff; the original line when a push made the thread outdated. */
	readonly line: number;
	readonly resolved: boolean;
	/** The first comment, then the replies in order. */
	readonly comments: readonly ReviewThreadComment[];
}

/** A top-level comment on a pull request. */
export interface IssueComment {
	readonly id: number;
	readonly body: string;
	readonly author: string;
}

/** An open pull request of a Repo and its head commit, as the Forge lists it. */
export interface OpenPullRequest {
	readonly number: number;
	readonly headSha: string;
}

/** Commits to push to a branch as a fast-forward from `oldSha` to `newSha`. */
export interface PushCommits {
	readonly branch: string;
	/** A git bundle that holds `newSha`. Its prerequisites are commits the Forge already has. */
	readonly bundle: Uint8Array;
	readonly oldSha: string;
	readonly newSha: string;
}

/** The Forge refused a push: the branch moved, or the push is not a fast-forward. */
export class PushRejected extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PushRejected";
	}
}

/** A person who signed in through the Forge's OAuth flow. */
export interface SignedInUser {
	readonly login: string;
	/**
	 * The answer about the organization that the sign-in asked about. `unconfirmed`: the Forge refused the question, as
	 * GitHub does when the GitHub App is not installed on the organization, and also for some people who are not members.
	 */
	readonly membership: "member" | "not-member" | "unconfirmed";
}

/** Dashboard sign-in through the Forge's OAuth flow (GitHub OAuth through the GitHub App). */
export interface ForgeSignIn {
	/** The Forge page that asks the user to sign in; it sends the browser back to `redirectUri` with a code. */
	authorizeUrl(request: { readonly clientId: string; readonly state: string; readonly redirectUri: string }): string;
	/**
	 * Exchange the code for the user, and ask whether the user is a member of `organization`. `undefined` when the
	 * Forge refuses the code.
	 */
	signIn(request: {
		readonly clientId: string;
		readonly clientSecret: string;
		readonly code: string;
		readonly redirectUri: string;
		readonly organization: string;
	}): Promise<SignedInUser | undefined>;
}

/** The change from one commit to a later commit whose history holds it. */
export interface CommitDiff {
	/** The unified diff from the earlier commit to the later one. */
	readonly diff: string;
	/**
	 * True when the Forge listed each commit between the two and none of them is a merge commit. A merge commit, as a
	 * merge of the base branch, puts code of another branch in the diff.
	 */
	readonly linear: boolean;
}

export interface Forge {
	/** The unified diff of a pull request, base to head. */
	getPullRequestDiff(pr: PullRequestRef): Promise<string>;
	/** Write every file of one commit into the empty folder `destination`. */
	downloadCommit(repo: RepoRef, sha: string, destination: string): Promise<void>;
	/** The check run on a head commit with this external ID, if one exists. */
	findCheck(repo: RepoRef, headSha: string, externalId: string): Promise<CheckRun | undefined>;
	/**
	 * The checks in a check suite of the Instance's GitHub App: the newest run of each external ID. A suite holds the
	 * checks of one app on one commit.
	 */
	listSuiteChecks(repo: RepoRef, suiteId: number): Promise<readonly CheckRun[]>;
	createCheck(repo: RepoRef, check: CreateCheck): Promise<CheckRun>;
	updateCheck(repo: RepoRef, checkId: number, change: UpdateCheck): Promise<CheckRun>;
	listReviews(pr: PullRequestRef): Promise<readonly PostedReview[]>;
	/** Post a review that only comments (it never approves or requests changes). */
	postReview(pr: PullRequestRef, review: PostReview): Promise<PostedReview>;
	getPullRequest(pr: PullRequestRef): Promise<PullRequest>;
	/** The permission of a user on the Repo; `none` for a user with no access. */
	getPermission(repo: RepoRef, login: string): Promise<Permission>;
	/** The checks on a head commit whose latest run failed, each with the end of its log. */
	listCheckFailures(repo: RepoRef, headSha: string): Promise<readonly CheckFailure[]>;
	/** Run a failed CI job again (`CheckFailure.jobId`), and on GitHub the jobs that depend on it, with the Forge credentials. */
	rerunJob(repo: RepoRef, jobId: number): Promise<void>;
	listComments(pr: PullRequestRef): Promise<readonly IssueComment[]>;
	postComment(pr: PullRequestRef, body: string): Promise<IssueComment>;
	/** The commit that a branch of the Repo points at now. */
	getBranchSha(repo: RepoRef, branch: string): Promise<string>;
	/**
	 * The unified diff from the commit `base` to the commit `head`, when the history of `head` holds `base`.
	 * `undefined` when it does not, as after a force push, or when the Forge does not know `base`.
	 */
	getCommitDiff(repo: RepoRef, base: string, head: string): Promise<CommitDiff | undefined>;
	/** Whether the history of the commit `sha` holds the commit `commit`, as after a merge of `commit` into it. */
	containsCommit(repo: RepoRef, sha: string, commit: string): Promise<boolean>;
	/** A git bundle with the history of `sha`, a commit on `branch`. Its refs are under `refs/open-ship/`. */
	exportBranch(repo: RepoRef, branch: string, sha: string): Promise<Uint8Array>;
	/**
	 * The Steward no longer works on `branch`: free the disk space that `exportBranch` keeps for it on the host, such as
	 * the copy of the branch in a git mirror. A later export of the branch works as the first one did.
	 */
	releaseBranch(repo: RepoRef, branch: string): Promise<void>;
	/**
	 * Push commits to a branch of the Repo with the Forge credentials. The push is a fast-forward or nothing: it never
	 * forces, never pushes tags, and throws `PushRejected` when the branch is not at `oldSha`.
	 */
	pushCommits(repo: RepoRef, push: PushCommits): Promise<void>;
	/** The text of a file at a ref (branch, tag or commit), or `undefined` when the file does not exist. */
	readFile(repo: RepoRef, path: string, ref: string): Promise<string | undefined>;
	/** The path of every file at a ref (branch, tag or commit), or `undefined` when the Forge cannot list them all. */
	listFiles(repo: RepoRef, ref: string): Promise<readonly string[] | undefined>;
	editComment(repo: RepoRef, commentId: number, body: string): Promise<IssueComment>;
	/** The name of the Repo's default branch. */
	getDefaultBranch(repo: RepoRef): Promise<string>;
	/** Every review on a pull request, oldest first, with its state now (a dismissed approval reads `dismissed`). */
	listSubmittedReviews(pr: PullRequestRef): Promise<readonly SubmittedReview[]>;
	/** Post a review that approves one commit of a pull request. */
	postApproval(pr: PullRequestRef, approval: PostApproval): Promise<SubmittedReview>;
	/** Dismiss a review, with a message that says why. */
	dismissReview(pr: PullRequestRef, reviewId: number, message: string): Promise<void>;
	/** Every open pull request of the Repo, drafts included, lowest number first. */
	listOpenPullRequests(repo: RepoRef): Promise<readonly OpenPullRequest[]>;
	/** The numbers of the open pull requests in the Repo whose head commit is `sha`. */
	listOpenPullRequestsWithHead(repo: RepoRef, sha: string): Promise<readonly number[]>;
	/** The logins of the authors of the pull request's commits. Commits whose author has no account are left out. */
	listCommitAuthors(pr: PullRequestRef): Promise<readonly string[]>;
	/** The logins of the members of a team (`org`, `team slug`), child teams included. */
	listTeamMembers(org: string, team: string): Promise<readonly string[]>;
	/** The review threads of a pull request: each inline review comment and its replies. */
	listReviewThreads(pr: PullRequestRef): Promise<readonly ReviewThread[]>;
	/** Reply in the thread of a review comment. `commentId` is the first comment of the thread. */
	replyToReviewComment(pr: PullRequestRef, commentId: number, body: string): Promise<void>;
	/** Mark a review thread as resolved. Resolving a resolved thread does nothing. */
	resolveReviewThread(pr: PullRequestRef, threadId: string): Promise<void>;
	/** Mark a resolved review thread as open again. Opening an open thread does nothing. */
	unresolveReviewThread(pr: PullRequestRef, threadId: string): Promise<void>;
	/**
	 * The numbers of the pull requests that a merge group commit holds, first in the queue first. Empty when the Forge
	 * finds none.
	 */
	listMergeGroupPullRequests(repo: RepoRef, group: MergeGroupRef): Promise<readonly number[]>;
	/** Add a label to a pull request. The Forge makes the label in the Repo when it is missing. Adding a label that is on the pull request does nothing. */
	addLabel(pr: PullRequestRef, label: string): Promise<void>;
	/** Remove a label from a pull request. Removing a label that is not on the pull request does nothing. */
	removeLabel(pr: PullRequestRef, label: string): Promise<void>;
	/** Add a reaction to a top-level comment of a pull request. Adding a reaction that the comment has does nothing. */
	addReaction(repo: RepoRef, commentId: number, reaction: CommentReaction): Promise<void>;
}
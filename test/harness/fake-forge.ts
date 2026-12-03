import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import type {
	CheckFailure,
	CheckRun,
	CommentReaction,
	CommitDiff,
	CreateCheck,
	Forge,
	IssueComment,
	MergeGroupRef,
	OpenPullRequest,
	Permission,
	PostApproval,
	PostedReview,
	PostReview,
	PullRequest,
	PullRequestRef,
	PushCommits,
	RepoRef,
	ReviewComment,
	ReviewThread,
	ReviewThreadComment,
	SubmittedReview,
	SubmittedReviewState,
	UpdateCheck,
} from "../../src/forge/forge.ts";
import type { ForgeSignIn, SignedInUser } from "../../src/forge/forge.ts";
import { PushRejected, repoFullName } from "../../src/forge/forge.ts";
import { changedPaths } from "../../src/forge/diff.ts";
import { git, GitError, gitBytes, isAncestor } from "../../src/git/git.ts";

/** A file of a commit: its text, or a symlink to `symlink`. */
export type FakeFile = string | { readonly symlink: string };

export interface FakePullRequest {
	readonly repo: string;
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly author: string;
	readonly authorType: "User" | "Bot";
	readonly draft: boolean;
	/** The head branch is in a fork, which belongs to the author, and not in the Repo. */
	readonly fork: boolean;
	readonly headRef: string;
	readonly headSha: string;
	readonly baseRef: string;
	readonly baseSha: string;
	readonly diff: string;
	/** False once `close` or `merge` closed the pull request. */
	readonly open: boolean;
	/** True once `merge` merged the pull request. */
	readonly merged?: boolean;
	/** Every file of the head commit, by path. */
	readonly files: Readonly<Record<string, FakeFile>>;
	/** The changed-file count that `getPullRequest` reports; without it, the files of `diff`. */
	readonly changedFiles?: number;
	/** The commit count that `getPullRequest` reports; without it, 1. */
	readonly commits?: number;
}

export type HeldOperation =
	| "createCheck"
	| "updateCheck"
	| "postReview"
	| "postComment"
	| "editComment"
	| "postApproval"
	| "dismissReview"
	| "addLabel"
	| "removeLabel"
	| "addReaction";

/**
 * The operations that `failNext` can make fail: each write that `holdNext` can hold, the download of a commit, and the
 * fetch of the diff of a pull request.
 */
export type FailingOperation = HeldOperation | "downloadCommit" | "getPullRequestDiff";

/** The login the fake Forge gives everything the Instance writes. */
export const OPEN_SHIP_LOGIN = "open-ship[bot]";

/** A review that a person or bot submitted, or an approval the Instance posted. */
export interface FakeSubmittedReview extends SubmittedReview {
	readonly repo: string;
	readonly pullNumber: number;
	/** The message the Instance gave when it dismissed the review. */
	readonly dismissMessage?: string;
}

export const REPO_CONFIG_PATH = ".open-ship/config.yml";
export const POLICY_PATH = ".open-ship/approvals.yml";

export interface FakeComment extends IssueComment {
	readonly repo: string;
	readonly pullNumber: number;
}

/** A commit on a branch of a fake git repository. */
export interface FakeCommit {
	readonly sha: string;
	readonly subject: string;
	readonly parents: readonly string[];
}

const GIT_IDENTITY = {
	GIT_AUTHOR_NAME: "Fake Developer",
	GIT_AUTHOR_EMAIL: "dev@example.com",
	GIT_COMMITTER_NAME: "Fake Developer",
	GIT_COMMITTER_EMAIL: "dev@example.com",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
};

/** A push to a branch of a Repo, as the fake Forge made it: the commits and the paths they add, change and remove. */
export interface FakePush {
	readonly repo: string;
	readonly branch: string;
	readonly before: string;
	readonly after: string;
	readonly added: readonly string[];
	readonly modified: readonly string[];
	readonly removed: readonly string[];
}

/** A merge queue commit that GitHub built: the base branch with the changes of each pull request in the group. */
export interface FakeMergeGroup {
	readonly repo: string;
	readonly headSha: string;
	/** The temporary branch, `gh-readonly-queue/<base>/pr-<n>-<base sha>`, named after the last pull request. */
	readonly headRef: string;
	readonly baseRef: string;
	readonly baseSha: string;
	/** The pull requests in the group, first in the queue first. */
	readonly pullRequests: readonly number[];
}

export interface FakeCheck extends CheckRun {
	readonly repo: string;
}

export interface FakeThread extends Omit<ReviewThread, "comments"> {
	readonly repo: string;
	readonly pullNumber: number;
	/** The first comment, then the replies in order. The Forge view adds `mine` from the author. */
	readonly comments: readonly Omit<ReviewThreadComment, "mine">[];
}

/** A review comment that a person or another app left on a line of a pull request. */
export interface FakeReviewComment {
	readonly id: number;
	readonly threadId: string;
	readonly repo: string;
	readonly pullNumber: number;
	readonly author: string;
	readonly authorType: "User" | "Bot";
	readonly path: string;
	readonly line: number;
	readonly body: string;
	/** The first comment of the thread, for a reply. */
	readonly inReplyTo: number | undefined;
}

export interface FakeReview {
	readonly id: number;
	readonly repo: string;
	readonly pullNumber: number;
	readonly commitId: string;
	readonly body: string;
	readonly event: "COMMENT";
	readonly comments: readonly ReviewComment[];
}

const DEFAULT_SUM = `export function sum(values: number[]): number {
	let total = 1;
	for (const v of values) total += v;
	return total;
}
`;

const DEFAULT_DIFF = `diff --git a/src/sum.ts b/src/sum.ts
index 1111111..2222222 100644
--- a/src/sum.ts
+++ b/src/sum.ts
@@ -1,3 +1,4 @@
 export function sum(values: number[]): number {
-	return values.reduce((a, b) => a + b, 0);
+	let total = 1;
+	for (const v of values) total += v;
+	return total;
 }
`;

/**
 * In-memory Forge for tests. Tests seed pull requests, send webhooks to the Instance, and then read what the
 * Instance wrote here: checks and reviews.
 */
export class FakeForge implements Forge, ForgeSignIn {
	readonly #orgMembers = new Set<string>();
	readonly #signInCodes = new Map<string, string>();
	readonly #refusedMembershipOrgs = new Set<string>();

	readonly #pulls = new Map<string, FakePullRequest>();
	readonly #checks: FakeCheck[] = [];
	/** Each `readFile` call, as `owner/repo@ref:path`. */
	readonly #fileReads: string[] = [];
	/** Each `getPullRequestDiff` call, as `owner/repo#number`. */
	readonly #diffFetches: string[] = [];
	/** The check suite of the Instance's GitHub App on each commit (`repo@sha`), by suite ID. */
	readonly #suites = new Map<string, number>();
	readonly #reviews: FakeReview[] = [];
	readonly #comments: FakeComment[] = [];
	/** The reactions of the Instance on each comment (`repo#commentId`), in the order it added them. */
	readonly #reactions = new Map<string, CommentReaction[]>();
	readonly #threads: FakeThread[] = [];
	readonly #files = new Map<string, string>();
	readonly #permissions = new Map<string, Permission>();
	readonly #failures = new Map<string, CheckFailure[]>();
	readonly #mergeable = new Map<string, boolean | null>();
	readonly #submitted: FakeSubmittedReview[] = [];
	readonly #defaultBranches = new Map<string, string>();
	readonly #teams = new Map<string, readonly string[]>();
	readonly #commitAuthors = new Map<string, readonly string[]>();
	readonly #mergeGroups: FakeMergeGroup[] = [];
	/** The labels of each pull request (`owner/repo#n`), in the order they were added. */
	readonly #labels = new Map<string, string[]>();
	/** The diff between two commits whose later one holds the earlier one, by `owner/repo@base...head`. */
	readonly #commitDiffs = new Map<string, CommitDiff>();
	/** The commit of each branch (`owner/repo@branch`) that `pushFiles` moved. */
	readonly #branchShas = new Map<string, string>();
	/** How many times the Instance read the members of each team (`org/team`). */
	readonly teamReads = new Map<string, number>();
	#gitRoot: Promise<string> | undefined;
	readonly #bares = new Map<string, Promise<string>>();
	#nextId = 1;
	#waiters: (() => void)[] = [];
	#holds = new Map<HeldOperation, { reached: () => void; released: Promise<void> }>();
	#writeErrors = new Map<FailingOperation, Error[]>();

	readonly #readFailures = new Map<string, string>();
	/** The refs (`owner/repo@ref`) whose files `listFiles` cannot list in full, as for a very large GitHub tree. */
	readonly #unlistable = new Set<string>();

	/** The time of a submitted review, in epoch milliseconds. The Instance test harness sets its test clock here. */
	now: () => number = () => Date.now();

	/** Each read of `path`, in any Repo and at any ref, throws an error with `message`, as a Forge outage would. */
	/** Make `listFiles` at a ref answer that it cannot list every file. */
	refuseListing(repo: string, ref: string): void {
		this.#unlistable.add(`${repo}@${ref}`);
	}

	failReads(path: string, message: string): void {
		this.#readFailures.set(path, message);
	}

	addPullRequest(pr: Partial<FakePullRequest> & { repo: string; number: number }): FakePullRequest {
		const full: FakePullRequest = {
			title: `Pull request ${pr.number}`,
			body: "",
			author: "octocat",
			authorType: "User",
			draft: false,
			fork: false,
			headRef: `feature-${pr.number}`,
			headSha: `head${pr.number}`.padEnd(40, "0"),
			baseRef: "main",
			baseSha: `base${pr.number}`.padEnd(40, "0"),
			diff: DEFAULT_DIFF,
			open: true,
			files: { "src/sum.ts": DEFAULT_SUM },
			...pr,
		};
		this.#pulls.set(`${pr.repo}#${pr.number}`, full);
		return full;
	}

	/**
	 * Put pull requests in a merge queue: GitHub builds one merge group commit with each of them, first in the queue
	 * first. The head ref names the last pull request, as GitHub does.
	 */
	addMergeGroup(
		pulls: readonly FakePullRequest[],
		fields: Partial<Pick<FakeMergeGroup, "headSha" | "baseRef" | "baseSha">> = {},
	): FakeMergeGroup {
		const first = pulls[0];
		const last = pulls.at(-1);
		if (!first || !last) throw new Error("FakeForge: a merge group needs a pull request");
		const baseRef = fields.baseRef ?? first.baseRef;
		const baseSha = fields.baseSha ?? `queue-base-${this.#mergeGroups.length + 1}`.padEnd(40, "0");
		const group: FakeMergeGroup = {
			repo: first.repo,
			headSha: fields.headSha ?? `queue-${this.#mergeGroups.length + 1}`.padEnd(40, "0"),
			headRef: `gh-readonly-queue/${baseRef}/pr-${last.number}-${baseSha}`,
			baseRef,
			baseSha,
			pullRequests: pulls.map((p) => p.number),
		};
		this.#mergeGroups.push(group);
		return group;
	}

	/**
	 * A new head commit on a pull request, as a push does. The diff stays the same unless `diff` is given. `change`: the
	 * push adds commits on top of the old head commit, and this is the diff from the old head commit to the new one.
	 * Without it, the history of the new head commit does not hold the old one, as after a force push. `merge`: one of the
	 * commits of the push is a merge commit, as after a merge of the base branch.
	 */
	push(pr: FakePullRequest, change: { headSha: string; diff?: string; baseSha?: string; change?: string; merge?: boolean }): FakePullRequest {
		const { change: commitDiff, merge = false, ...fields } = change;
		const old = this.#pull({ repo: parseRepo(pr.repo), number: pr.number });
		if (commitDiff !== undefined) this.#commitDiffs.set(`${old.repo}@${old.headSha}...${fields.headSha}`, { diff: commitDiff, linear: !merge });
		return this.addPullRequest({ ...old, ...fields });
	}

	/** Merge a pull request, as a person does on GitHub: it is closed and merged. */
	merge(pr: FakePullRequest): FakePullRequest {
		return this.addPullRequest({ ...this.#pull({ repo: parseRepo(pr.repo), number: pr.number }), open: false, merged: true });
	}

	/** Close a pull request, as a person does on GitHub. */
	close(pr: FakePullRequest): FakePullRequest {
		return this.addPullRequest({ ...this.#pull({ repo: parseRepo(pr.repo), number: pr.number }), open: false });
	}

	/** Each `readFile` call at a ref of a Repo, oldest first: the paths it asked for, found or not. */
	fileReads(repo: string, ref: string): readonly string[] {
		const prefix = `${repo}@${ref}:`;
		return this.#fileReads.filter((r) => r.startsWith(prefix)).map((r) => r.slice(prefix.length));
	}

	/** How many times the Instance asked for the diff of a pull request, failed calls included. */
	diffFetches(repo: string, number: number): number {
		return this.#diffFetches.filter((f) => f === `${repo}#${number}`).length;
	}

	/** Write a file at a ref for `readFile`; `undefined` deletes it. */
	setFile(repo: string, ref: string, path: string, content: string | undefined): void {
		const key = `${repo}@${ref}:${path}`;
		if (content === undefined) this.#files.delete(key);
		else this.#files.set(key, content);
	}

	/** Write `.open-ship/config.yml` at a ref (default `main`). An object is written as YAML. */
	setRepoConfig(repo: string, config: string | Record<string, unknown>, ref = "main"): void {
		this.setFile(repo, ref, REPO_CONFIG_PATH, typeof config === "string" ? config : stringify(config));
	}

	/** Write `.open-ship/approvals.yml` at a ref (default `main`). An object is written as YAML. */
	setPolicy(repo: string, policy: string | Record<string, unknown>, ref = "main"): void {
		this.setFile(repo, ref, POLICY_PATH, typeof policy === "string" ? policy : stringify(policy));
	}

	/**
	 * Write the definition of a Classifier, `.open-ship/classifiers/<name>/def.yml`, at a ref (default `main`). An
	 * object is written as YAML. `prompt` writes `prompt.md` beside it.
	 */
	setClassifier(repo: string, name: string, definition: string | Record<string, unknown>, ref = "main", prompt?: string): void {
		const folder = `.open-ship/classifiers/${name}`;
		this.setFile(repo, ref, `${folder}/def.yml`, typeof definition === "string" ? definition : stringify(definition));
		if (prompt !== undefined) this.setFile(repo, ref, `${folder}/prompt.md`, prompt);
	}

	/**
	 * Push one commit to `branch` that writes `files` (`undefined` deletes a file), as a person's push does, and return
	 * the push with the paths it adds, changes and removes. Send it with `TestInstance.sendFilePush`.
	 */
	pushFiles(repo: string, branch: string, files: Readonly<Record<string, string | undefined>>): FakePush {
		const key = `${repo}@${branch}`;
		const before = this.#branchShas.get(key) ?? `${branch}-start`.padEnd(40, "0");
		const after = `push-${this.#nextId++}`.padEnd(40, "0");
		this.#branchShas.set(key, after);
		const added: string[] = [];
		const modified: string[] = [];
		const removed: string[] = [];
		for (const [path, content] of Object.entries(files)) {
			const exists = this.#files.has(`${key}:${path}`);
			if (content === undefined) {
				if (exists) removed.push(path);
			} else (exists ? modified : added).push(path);
			this.setFile(repo, branch, path, content);
		}
		return { repo, branch, before, after, added, modified, removed };
	}

	/** Set the default branch of a Repo. Without one it is `main`. */
	setDefaultBranch(repo: string, branch: string): void {
		this.#defaultBranches.set(repo, branch);
	}

	/** Set the members of a team, named `org/team`. */
	setTeam(team: string, members: readonly string[]): void {
		this.#teams.set(team.toLowerCase(), members);
	}

	/** Set the logins of a pull request's commit authors. Without them, the pull request author wrote every commit. */
	setCommitAuthors(repo: string, pullNumber: number, logins: readonly string[]): void {
		this.#commitAuthors.set(`${repo}#${pullNumber}`, logins);
	}

	/** A person or bot submits a review on a pull request; the default commit is the head commit. */
	addSubmittedReview(
		pr: FakePullRequest,
		review: { author: string; state: SubmittedReviewState; authorType?: "User" | "Bot"; commitId?: string; body?: string },
	): FakeSubmittedReview {
		const pull = this.#pull({ repo: parseRepo(pr.repo), number: pr.number });
		const added: FakeSubmittedReview = {
			id: this.#nextId++,
			repo: pull.repo,
			pullNumber: pull.number,
			author: review.author,
			authorIsBot: review.authorType === "Bot",
			mine: false,
			state: review.state,
			commitId: review.commitId ?? pull.headSha,
			body: review.body ?? "",
			submittedAt: new Date(this.now()).toISOString(),
		};
		this.#submitted.push(added);
		this.#changed();
		return added;
	}

	/** Every approving review the Instance posted on a pull request, with its state now. */
	approvals(repo: string, pullNumber: number): readonly FakeSubmittedReview[] {
		return this.#submitted.filter((r) => r.mine && r.repo === repo && r.pullNumber === pullNumber);
	}

	checks(repo?: string): readonly FakeCheck[] {
		return this.#checks.filter((c) => repo === undefined || c.repo === repo);
	}

	/** The ID of the check suite of the Instance's GitHub App on a commit. GitHub makes one suite for each app and commit. */
	checkSuiteId(repo: string, headSha: string): number {
		const key = `${repo}@${headSha}`;
		let id = this.#suites.get(key);
		if (id === undefined) {
			id = 90_000 + this.#suites.size;
			this.#suites.set(key, id);
		}
		return id;
	}

	/** Every review the Instance posted, in posting order. */
	reviews(repo?: string, pullNumber?: number): readonly FakeReview[] {
		return this.#reviews.filter(
			(r) => (repo === undefined || r.repo === repo) && (pullNumber === undefined || r.pullNumber === pullNumber),
		);
	}

	/** Every top-level comment the Instance posted on a pull request, in posting order. */
	comments(repo: string, pullNumber: number): readonly FakeComment[] {
		return this.#comments.filter((c) => c.repo === repo && c.pullNumber === pullNumber);
	}

	/** The reactions that the Instance put on a comment, in the order it added them. */
	reactions(repo: string, commentId: number): readonly CommentReaction[] {
		return [...(this.#reactions.get(`${repo}#${commentId}`) ?? [])];
	}

	/** The labels on a pull request now, in the order they were added. */
	labels(repo: string, pullNumber: number): readonly string[] {
		return [...(this.#labels.get(`${repo}#${pullNumber}`) ?? [])];
	}

	/** Every review thread on a pull request, in posting order. */
	threads(repo: string, pullNumber: number): readonly FakeThread[] {
		return this.#threads.filter((t) => t.repo === repo && t.pullNumber === pullNumber);
	}

	/**
	 * A person (or another app) leaves a review comment: a new thread on a line, or a reply to the first comment of
	 * a thread with `inReplyTo`. Send it to the Instance with `TestInstance.sendReviewComment`.
	 */
	addReviewComment(
		pr: FakePullRequest,
		comment: { author: string; authorType?: "User" | "Bot"; path: string; line: number; body: string; inReplyTo?: number },
	): FakeReviewComment {
		const id = this.#nextId++;
		let threadId: string;
		if (comment.inReplyTo === undefined) {
			threadId = `thread-${this.#nextId++}`;
			this.#threads.push({
				id: threadId,
				repo: pr.repo,
				pullNumber: pr.number,
				path: comment.path,
				line: comment.line,
				resolved: false,
				comments: [{ id, author: comment.author, body: comment.body }],
			});
		} else {
			const thread = this.#threadOfComment(comment.inReplyTo);
			threadId = thread.id;
			this.#appendToThread(threadId, { id, author: comment.author, body: comment.body });
		}
		this.#changed();
		return {
			id,
			threadId,
			repo: pr.repo,
			pullNumber: pr.number,
			author: comment.author,
			authorType: comment.authorType ?? "User",
			path: comment.path,
			line: comment.line,
			body: comment.body,
			inReplyTo: comment.inReplyTo,
		};
	}

	#threadOfComment(commentId: number): FakeThread {
		const thread = this.#threads.find((t) => t.comments.some((c) => c.id === commentId));
		if (!thread) throw new Error(`FakeForge: no review comment ${commentId}`);
		return thread;
	}

	#appendToThread(threadId: string, comment: { id: number; author: string; body: string }): void {
		const index = this.#threads.findIndex((t) => t.id === threadId);
		const thread = this.#threads[index]!;
		this.#threads[index] = { ...thread, comments: [...thread.comments, comment] };
	}

	/** A person replies in a review thread. */
	replyToThread(threadId: string, author: string, body: string): void {
		const index = this.#threads.findIndex((t) => t.id === threadId);
		if (index < 0) throw new Error(`FakeForge: no thread ${threadId}`);
		const thread = this.#threads[index]!;
		this.#threads[index] = { ...thread, comments: [...thread.comments, { author, body }] };
		this.#changed();
	}

	/** Make a user a member of a GitHub organization, for dashboard sign-in. */
	addOrgMember(org: string, login: string): void {
		this.#orgMembers.add(`${org.toLowerCase()}:${login.toLowerCase()}`);
	}

	/** Make GitHub refuse the membership check for an organization, as it does when the app is not installed there. */
	refuseMembershipCheck(org: string): void {
		this.#refusedMembershipOrgs.add(org.toLowerCase());
	}

	/** An OAuth code that signs `login` in once, as GitHub hands it to the dashboard callback. */
	signInCode(login: string): string {
		const code = `oauth-code-${this.#nextId++}`;
		this.#signInCodes.set(code, login);
		return code;
	}

	authorizeUrl(request: { clientId: string; state: string; redirectUri: string }): string {
		const query = new URLSearchParams({ client_id: request.clientId, state: request.state, redirect_uri: request.redirectUri });
		return `https://github.com/login/oauth/authorize?${query}`;
	}

	async signIn(request: { code: string; organization: string }): Promise<SignedInUser | undefined> {
		const login = this.#signInCodes.get(request.code);
		this.#signInCodes.delete(request.code);
		if (login === undefined) return undefined;
		const org = request.organization.toLowerCase();
		if (this.#refusedMembershipOrgs.has(org)) return { login, membership: "unconfirmed" };
		return { login, membership: this.#orgMembers.has(`${org}:${login.toLowerCase()}`) ? "member" : "not-member" };
	}

	/** Set a user's permission on a Repo. Users without one have write access. */
	setPermission(repo: string, login: string, permission: Permission): void {
		this.#permissions.set(`${repo}:${login.toLowerCase()}`, permission);
	}

	/** Make a check on a head commit fail, with this log. `actions`: a GitHub Actions job ran it, so it can be re-run. */
	addCheckFailure(repo: string, headSha: string, failure: { name: string; log: string; summary?: string; actions?: boolean }): void {
		const key = `${repo}@${headSha}`;
		const list = this.#failures.get(key) ?? [];
		list.push({
			name: failure.name,
			log: failure.log,
			summary: failure.summary ?? `${failure.name} failed`,
			...(failure.actions && { jobId: this.#nextId++ }),
		});
		this.#failures.set(key, list);
		this.#changed();
	}

	/** Every job re-run the Instance asked for, in order: the check and the head commit of the job. */
	readonly reruns: { readonly repo: string; readonly headSha: string; readonly name: string }[] = [];

	/**
	 * Create a real bare git repository for `pr.repo` with a base branch and a head branch, and a pull request between
	 * them. `base` files are the base commit; `head` files change or add files in one commit on top of it.
	 */
	async addGitPullRequest(
		pr: Partial<FakePullRequest> & { repo: string; number: number },
		files: { readonly base: Readonly<Record<string, string>>; readonly head: Readonly<Record<string, string>> },
	): Promise<FakePullRequest> {
		const bare = await this.#bare(pr.repo);
		const baseRef = pr.baseRef ?? "main";
		const headRef = pr.headRef ?? `feature-${pr.number}`;
		const work = await mkdtemp(join(await this.#root(), "work-"));
		const opts = { cwd: work, env: GIT_IDENTITY };
		await git(["init", "-q", "-b", baseRef], opts);
		const commitFiles = async (entries: Readonly<Record<string, string>>, message: string) => {
			for (const [path, content] of Object.entries(entries)) {
				await mkdir(dirname(join(work, path)), { recursive: true });
				await writeFile(join(work, path), content);
			}
			await git(["add", "-A"], opts);
			await git(["commit", "-q", "-m", message], opts);
			return git(["rev-parse", "HEAD"], opts);
		};
		const baseSha = await commitFiles(files.base, "Base commit");
		await git(["checkout", "-q", "-b", headRef], opts);
		const headSha = await commitFiles(files.head, `Change for pull request ${pr.number}`);
		const diff = await git(["diff", baseSha, headSha], opts);
		await git(["push", "-q", bare, baseRef, headRef], opts);
		await rm(work, { recursive: true, force: true });
		return this.addPullRequest({ ...pr, baseRef, headRef, baseSha, headSha, diff: `${diff}\n` });
	}

	/**
	 * Commit `files` on top of `branch` of a fake git repository, as a person's push does, and return the new commit.
	 * Pull requests whose base or head branch it is follow it.
	 */
	async commitToBranch(repo: string, branch: string, files: Readonly<Record<string, string>>, message: string): Promise<string> {
		const bare = await this.#bare(repo);
		const work = await mkdtemp(join(await this.#root(), "work-"));
		const opts = { cwd: work, env: GIT_IDENTITY };
		await git(["clone", "-q", "--branch", branch, bare, "."], opts);
		for (const [path, content] of Object.entries(files)) {
			await mkdir(dirname(join(work, path)), { recursive: true });
			await writeFile(join(work, path), content);
		}
		await git(["add", "-A"], opts);
		await git(["commit", "-q", "-m", message], opts);
		const sha = await git(["rev-parse", "HEAD"], opts);
		await git(["push", "-q", "origin", branch], opts);
		await rm(work, { recursive: true, force: true });
		for (const [key, pull] of this.#pulls) {
			if (pull.repo !== repo) continue;
			if (pull.baseRef === branch) this.#pulls.set(key, { ...pull, baseSha: sha });
			if (!pull.fork && pull.headRef === branch) this.#pulls.set(key, { ...pull, headSha: sha });
		}
		this.#changed();
		return sha;
	}

	/** Make `getPullRequest` report this mergeable state, such as `null` while GitHub computes it; `undefined` undoes it. */
	setMergeable(pr: FakePullRequest, mergeable: boolean | null | undefined): void {
		const key = `${pr.repo}#${pr.number}`;
		if (mergeable === undefined) this.#mergeable.delete(key);
		else this.#mergeable.set(key, mergeable);
	}

	/** The commit a branch of a fake git repository points at. */
	async branchHead(repo: string, branch: string): Promise<string> {
		return git(["rev-parse", `refs/heads/${branch}`], { cwd: await this.#bare(repo) });
	}

	/** Commits on `branch` after `sinceSha`, newest first. */
	async commitsSince(repo: string, branch: string, sinceSha: string): Promise<readonly FakeCommit[]> {
		const out = await git(["log", "--format=%H%x09%P%x09%s", `${sinceSha}..refs/heads/${branch}`], {
			cwd: await this.#bare(repo),
		});
		return out
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [sha, parents, subject] = line.split("\t") as [string, string, string];
				return { sha, subject, parents: parents.split(" ").filter(Boolean) };
			});
	}

	/** Every branch and tag of a fake git repository, as `refs/...` names. */
	async refs(repo: string): Promise<readonly string[]> {
		const out = await git(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags"], {
			cwd: await this.#bare(repo),
		});
		return out.split("\n").filter(Boolean);
	}

	/** A file's content at a ref of a fake git repository. */
	async fileAt(repo: string, ref: string, path: string): Promise<string> {
		return git(["show", `${ref}:${path}`], { cwd: await this.#bare(repo) });
	}

	/** Remove the fake git repositories. */
	async dispose(): Promise<void> {
		if (this.#gitRoot) await rm(await this.#gitRoot, { recursive: true, force: true });
		this.#gitRoot = undefined;
		this.#bares.clear();
	}

	#root(): Promise<string> {
		this.#gitRoot ??= mkdtemp(join(tmpdir(), "open-ship-forge-"));
		return this.#gitRoot;
	}

	#bare(repo: string): Promise<string> {
		let found = this.#bares.get(repo);
		if (!found) {
			found = (async () => {
				const path = join(await this.#root(), `${repo}.git`);
				await mkdir(path, { recursive: true });
				await git(["init", "-q", "--bare", path], { cwd: path });
				return path;
			})();
			this.#bares.set(repo, found);
		}
		return found;
	}

	/** Resolves when `predicate` holds over the fake state; rejects after `timeoutMs`. */
	async waitFor(predicate: (forge: FakeForge) => boolean, timeoutMs = 10_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!predicate(this)) {
			const left = deadline - Date.now();
			if (left <= 0) throw new Error("FakeForge.waitFor timed out");
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, Math.min(left, 50));
				this.#waiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	}

	/**
	 * The next call of `operation` writes at once, then does not return until `release()`. It simulates a crash
	 * after a Forge write landed and before the Instance recorded it. `reached` resolves once the write is done.
	 */
	holdNext(operation: HeldOperation): { reached: Promise<void>; release: () => void } {
		let reached!: () => void;
		let release!: () => void;
		const reachedPromise = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.#holds.set(operation, { reached, released });
		return { reached: reachedPromise, release };
	}

	/**
	 * The next `times` calls of `operation` throw `error` and write nothing, as a Forge that answers with an error
	 * does. Make the error with `forgeHttpError`.
	 */
	failNext(operation: FailingOperation, error: Error, times = 1): void {
		this.#writeErrors.set(operation, [...(this.#writeErrors.get(operation) ?? []), ...Array.from({ length: times }, () => error)]);
	}

	#beforeWrite(operation: FailingOperation): void {
		const error = this.#writeErrors.get(operation)?.shift();
		if (error) throw error;
	}

	async #afterWrite(operation: HeldOperation): Promise<void> {
		const hold = this.#holds.get(operation);
		if (!hold) return;
		this.#holds.delete(operation);
		hold.reached();
		await hold.released;
	}

	#changed(): void {
		const waiters = this.#waiters;
		this.#waiters = [];
		for (const w of waiters) w();
	}

	#pull(pr: PullRequestRef): FakePullRequest {
		const found = this.#pulls.get(`${repoFullName(pr.repo)}#${pr.number}`);
		if (!found) throw new Error(`FakeForge: no pull request ${repoFullName(pr.repo)}#${pr.number}`);
		return found;
	}

	async getPullRequestDiff(pr: PullRequestRef): Promise<string> {
		this.#diffFetches.push(`${repoFullName(pr.repo)}#${pr.number}`);
		this.#beforeWrite("getPullRequestDiff");
		return this.#pull(pr).diff;
	}

	async listMergeGroupPullRequests(repo: RepoRef, group: MergeGroupRef): Promise<readonly number[]> {
		const found = this.#mergeGroups.find((g) => g.repo === repoFullName(repo) && g.headSha === group.headSha);
		return found?.pullRequests ?? [];
	}

	async downloadCommit(repo: RepoRef, sha: string, destination: string): Promise<void> {
		this.#beforeWrite("downloadCommit");
		const pull = [...this.#pulls.values()].find((p) => p.repo === repoFullName(repo) && p.headSha === sha);
		if (!pull) throw new Error(`FakeForge: no commit ${sha} in ${repoFullName(repo)}`);
		for (const [path, content] of Object.entries(pull.files)) {
			const target = join(destination, path);
			await mkdir(dirname(target), { recursive: true });
			if (typeof content === "string") await writeFile(target, content);
			else await symlink(content.symlink, target);
		}
	}

	async findCheck(repo: RepoRef, headSha: string, externalId: string): Promise<CheckRun | undefined> {
		return this.#checks.find((c) => c.repo === repoFullName(repo) && c.headSha === headSha && c.externalId === externalId);
	}

	async listSuiteChecks(repo: RepoRef, suiteId: number): Promise<readonly CheckRun[]> {
		const key = [...this.#suites].find(([, id]) => id === suiteId)?.[0];
		return this.#checks.filter((c) => `${c.repo}@${c.headSha}` === key && c.repo === repoFullName(repo));
	}

	async createCheck(repo: RepoRef, check: CreateCheck): Promise<CheckRun> {
		this.#beforeWrite("createCheck");
		const created: FakeCheck = {
			id: this.#nextId++,
			repo: repoFullName(repo),
			name: check.name,
			headSha: check.headSha,
			externalId: check.externalId,
			status: check.status,
			conclusion: check.conclusion,
			output: check.output,
		};
		this.#checks.push(created);
		this.#changed();
		await this.#afterWrite("createCheck");
		return created;
	}

	async updateCheck(repo: RepoRef, checkId: number, change: UpdateCheck): Promise<CheckRun> {
		this.#beforeWrite("updateCheck");
		const index = this.#checks.findIndex((c) => c.id === checkId && c.repo === repoFullName(repo));
		if (index < 0) throw new Error(`FakeForge: no check ${checkId}`);
		const updated: FakeCheck = {
			...this.#checks[index]!,
			...(change.status !== undefined && { status: change.status }),
			// A check that leaves `completed` has no conclusion, as on GitHub, where a new run takes its place.
			...(change.status !== undefined && change.status !== "completed" && { conclusion: undefined }),
			...(change.conclusion !== undefined && { conclusion: change.conclusion }),
			...(change.output !== undefined && { output: change.output }),
		};
		this.#checks[index] = updated;
		this.#changed();
		await this.#afterWrite("updateCheck");
		return updated;
	}

	async listReviews(pr: PullRequestRef): Promise<readonly PostedReview[]> {
		return this.reviews(repoFullName(pr.repo), pr.number).map((r) => ({ id: r.id, body: r.body }));
	}

	async postReview(pr: PullRequestRef, review: PostReview): Promise<PostedReview> {
		this.#beforeWrite("postReview");
		const pull = this.#pull(pr);
		const posted: FakeReview = {
			id: this.#nextId++,
			repo: pull.repo,
			pullNumber: pull.number,
			commitId: review.commitId,
			body: review.body,
			event: "COMMENT",
			comments: [...review.comments],
		};
		this.#reviews.push(posted);
		for (const c of review.comments) {
			this.#threads.push({
				id: `thread-${this.#nextId++}`,
				repo: pull.repo,
				pullNumber: pull.number,
				path: c.path,
				line: c.line,
				resolved: false,
				comments: [{ id: this.#nextId++, author: "open-ship[bot]", body: c.body }],
			});
		}
		this.#changed();
		await this.#afterWrite("postReview");
		return { id: posted.id, body: posted.body };
	}

	async getPullRequest(pr: PullRequestRef): Promise<PullRequest> {
		const p = this.#pull(pr);
		const key = `${p.repo}#${p.number}`;
		const mergeable = this.#mergeable.has(key) ? this.#mergeable.get(key)! : await this.#mergesCleanly(p);
		return {
			mergeable,
			number: p.number,
			title: p.title,
			body: p.body,
			draft: p.draft,
			open: p.open,
			merged: p.merged === true,
			author: p.author,
			authorIsBot: p.authorType === "Bot",
			headRef: p.headRef,
			headSha: p.headSha,
			fork: p.fork,
			baseRef: p.baseRef,
			baseSha: p.baseSha,
			changedFiles: p.changedFiles ?? changedPaths(p.diff).length,
			commits: p.commits ?? 1,
		};
	}

	/** Whether the head commit merges into the base branch with no conflict. A pull request with no git repository does. */
	async #mergesCleanly(p: FakePullRequest): Promise<boolean> {
		const bare = this.#bares.get(p.repo);
		if (!bare) return true;
		try {
			await git(["merge-tree", "--write-tree", "--no-messages", `refs/heads/${p.baseRef}`, p.headSha], { cwd: await bare });
			return true;
		} catch (error) {
			if (error instanceof GitError && error.exitCode === 1) return false;
			throw error;
		}
	}

	async getPermission(repo: RepoRef, login: string): Promise<Permission> {
		return this.#permissions.get(`${repoFullName(repo)}:${login.toLowerCase()}`) ?? "write";
	}

	async listCheckFailures(repo: RepoRef, headSha: string): Promise<readonly CheckFailure[]> {
		return [...(this.#failures.get(`${repoFullName(repo)}@${headSha}`) ?? [])];
	}

	async rerunJob(repo: RepoRef, jobId: number): Promise<void> {
		for (const [key, list] of this.#failures) {
			const index = list.findIndex((f) => f.jobId === jobId);
			if (!key.startsWith(`${repoFullName(repo)}@`) || index < 0) continue;
			this.reruns.push({ repo: repoFullName(repo), headSha: key.slice(key.indexOf("@") + 1), name: list[index]!.name });
			// The job runs again, so the check no longer fails. A test adds the failure again to make the new run fail.
			list.splice(index, 1);
			this.#changed();
			return;
		}
		throw forgeHttpError(404, `FakeForge: no failed job ${jobId}`);
	}

	async listComments(pr: PullRequestRef): Promise<readonly IssueComment[]> {
		return this.comments(repoFullName(pr.repo), pr.number).map((c) => ({ id: c.id, body: c.body, author: c.author }));
	}

	async postComment(pr: PullRequestRef, body: string): Promise<IssueComment> {
		this.#beforeWrite("postComment");
		const pull = this.#pull(pr);
		const comment: FakeComment = { id: this.#nextId++, repo: pull.repo, pullNumber: pull.number, body, author: "open-ship[bot]" };
		this.#comments.push(comment);
		this.#changed();
		await this.#afterWrite("postComment");
		return { id: comment.id, body, author: comment.author };
	}

	async editComment(repo: RepoRef, commentId: number, body: string): Promise<IssueComment> {
		this.#beforeWrite("editComment");
		const index = this.#comments.findIndex((c) => c.id === commentId && c.repo === repoFullName(repo));
		if (index < 0) throw new Error(`FakeForge: no comment ${commentId}`);
		const edited: FakeComment = { ...this.#comments[index]!, body };
		this.#comments[index] = edited;
		this.#changed();
		await this.#afterWrite("editComment");
		return { id: edited.id, body, author: edited.author };
	}

	async getDefaultBranch(repo: RepoRef): Promise<string> {
		return this.#defaultBranches.get(repoFullName(repo)) ?? "main";
	}

	async listSubmittedReviews(pr: PullRequestRef): Promise<readonly SubmittedReview[]> {
		const name = repoFullName(pr.repo);
		const comments: SubmittedReview[] = this.reviews(name, pr.number).map((r) => ({
			id: r.id,
			author: OPEN_SHIP_LOGIN,
			authorIsBot: true,
			mine: true,
			state: "commented",
			commitId: r.commitId,
			body: r.body,
		}));
		const submitted = this.#submitted.filter((r) => r.repo === name && r.pullNumber === pr.number);
		return [...comments, ...submitted]
			.sort((a, b) => a.id - b.id)
			.map(({ id, author, authorIsBot, mine, state, commitId, body, submittedAt }) => ({
				id,
				author,
				authorIsBot,
				mine,
				state,
				commitId,
				body,
				...(submittedAt !== undefined && { submittedAt }),
			}));
	}

	async postApproval(pr: PullRequestRef, approval: PostApproval): Promise<SubmittedReview> {
		this.#beforeWrite("postApproval");
		const pull = this.#pull(pr);
		const posted: FakeSubmittedReview = {
			id: this.#nextId++,
			repo: pull.repo,
			pullNumber: pull.number,
			author: OPEN_SHIP_LOGIN,
			authorIsBot: true,
			mine: true,
			state: "approved",
			commitId: approval.commitId,
			body: approval.body,
			submittedAt: new Date(this.now()).toISOString(),
		};
		this.#submitted.push(posted);
		this.#changed();
		await this.#afterWrite("postApproval");
		return posted;
	}

	async dismissReview(pr: PullRequestRef, reviewId: number, message: string): Promise<void> {
		this.#beforeWrite("dismissReview");
		const index = this.#submitted.findIndex((r) => r.id === reviewId && r.repo === repoFullName(pr.repo));
		if (index < 0) throw new Error(`FakeForge: no review ${reviewId}`);
		const review = this.#submitted[index]!;
		if (review.state !== "approved" && review.state !== "changes_requested") {
			throw new Error(`FakeForge: review ${reviewId} is ${review.state} and cannot be dismissed`);
		}
		this.#submitted[index] = { ...review, state: "dismissed", dismissMessage: message };
		this.#changed();
		await this.#afterWrite("dismissReview");
	}

	async listOpenPullRequestsWithHead(repo: RepoRef, sha: string): Promise<readonly number[]> {
		return [...this.#pulls.values()].filter((p) => p.repo === repoFullName(repo) && p.open && p.headSha === sha).map((p) => p.number);
	}

	async listOpenPullRequests(repo: RepoRef): Promise<readonly OpenPullRequest[]> {
		return [...this.#pulls.values()]
			.filter((p) => p.repo === repoFullName(repo) && p.open)
			.sort((a, b) => a.number - b.number)
			.map((p) => ({ number: p.number, headSha: p.headSha }));
	}

	async listCommitAuthors(pr: PullRequestRef): Promise<readonly string[]> {
		const pull = this.#pull(pr);
		return this.#commitAuthors.get(`${pull.repo}#${pull.number}`) ?? [pull.author];
	}

	async listTeamMembers(org: string, team: string): Promise<readonly string[]> {
		const key = `${org}/${team}`.toLowerCase();
		this.teamReads.set(key, (this.teamReads.get(key) ?? 0) + 1);
		return this.#teams.get(key) ?? [];
	}

	async listReviewThreads(pr: PullRequestRef): Promise<readonly ReviewThread[]> {
		return this.threads(repoFullName(pr.repo), pr.number).map(({ id, path, line, resolved, comments }) => ({
			id,
			path,
			line,
			resolved,
			comments: comments.map((c) => ({ ...c, mine: c.author === OPEN_SHIP_LOGIN })),
		}));
	}

	async replyToReviewComment(pr: PullRequestRef, commentId: number, body: string): Promise<void> {
		const thread = this.#threadOfComment(commentId);
		if (thread.repo !== repoFullName(pr.repo) || thread.pullNumber !== pr.number) throw new Error(`FakeForge: comment ${commentId} is not on this pull request`);
		if (thread.comments[0]?.id !== commentId) throw new Error("FakeForge: GitHub takes replies only to the first comment of a thread");
		this.#appendToThread(thread.id, { id: this.#nextId++, author: "open-ship[bot]", body });
		this.#changed();
	}

	async resolveReviewThread(pr: PullRequestRef, threadId: string): Promise<void> {
		const index = this.#threads.findIndex(
			(t) => t.id === threadId && t.repo === repoFullName(pr.repo) && t.pullNumber === pr.number,
		);
		if (index < 0) throw new Error(`FakeForge: no thread ${threadId}`);
		this.#threads[index] = { ...this.#threads[index]!, resolved: true };
		this.#changed();
	}

	async unresolveReviewThread(pr: PullRequestRef, threadId: string): Promise<void> {
		const index = this.#threads.findIndex(
			(t) => t.id === threadId && t.repo === repoFullName(pr.repo) && t.pullNumber === pr.number,
		);
		if (index < 0) throw new Error(`FakeForge: no thread ${threadId}`);
		this.#threads[index] = { ...this.#threads[index]!, resolved: false };
		this.#changed();
	}

	async addLabel(pr: PullRequestRef, label: string): Promise<void> {
		this.#beforeWrite("addLabel");
		const key = `${this.#pull(pr).repo}#${pr.number}`;
		const labels = this.#labels.get(key) ?? [];
		if (!labels.includes(label)) this.#labels.set(key, [...labels, label]);
		this.#changed();
		await this.#afterWrite("addLabel");
	}

	async removeLabel(pr: PullRequestRef, label: string): Promise<void> {
		this.#beforeWrite("removeLabel");
		const key = `${this.#pull(pr).repo}#${pr.number}`;
		this.#labels.set(key, (this.#labels.get(key) ?? []).filter((l) => l !== label));
		this.#changed();
		await this.#afterWrite("removeLabel");
	}

	async addReaction(repo: RepoRef, commentId: number, reaction: CommentReaction): Promise<void> {
		this.#beforeWrite("addReaction");
		const key = `${repoFullName(repo)}#${commentId}`;
		const reactions = this.#reactions.get(key) ?? [];
		// As on GitHub, the same reaction from the same app counts once.
		if (!reactions.includes(reaction)) this.#reactions.set(key, [...reactions, reaction]);
		this.#changed();
		await this.#afterWrite("addReaction");
	}

	async readFile(repo: RepoRef, path: string, ref: string): Promise<string | undefined> {
		this.#fileReads.push(`${repoFullName(repo)}@${ref}:${path}`);
		const failure = this.#readFailures.get(path);
		if (failure !== undefined) throw new Error(failure);
		return this.#files.get(`${repoFullName(repo)}@${ref}:${path}`);
	}

	async listFiles(repo: RepoRef, ref: string): Promise<readonly string[] | undefined> {
		if (this.#unlistable.has(`${repoFullName(repo)}@${ref}`)) return undefined;
		const prefix = `${repoFullName(repo)}@${ref}:`;
		return [...this.#files.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
	}

	async getBranchSha(repo: RepoRef, branch: string): Promise<string> {
		return this.branchHead(repoFullName(repo), branch);
	}

	async getCommitDiff(repo: RepoRef, base: string, head: string): Promise<CommitDiff | undefined> {
		if (base === head) return { diff: "", linear: true };
		return this.#commitDiffs.get(`${repoFullName(repo)}@${base}...${head}`);
	}

	async containsCommit(repo: RepoRef, sha: string, commit: string): Promise<boolean> {
		return isAncestor(commit, sha, { cwd: await this.#bare(repoFullName(repo)) });
	}

	async exportBranch(repo: RepoRef, branch: string, sha: string): Promise<Uint8Array> {
		const cwd = await this.#bare(repoFullName(repo));
		if (!(await isAncestor(sha, `refs/heads/${branch}`, { cwd }))) throw new Error(`FakeForge: ${sha} is not on ${branch}`);
		const ref = `refs/open-ship/export/${sha}`;
		await git(["update-ref", ref, sha], { cwd });
		const bundle = await gitBytes(["bundle", "create", "-q", "-", ref], { cwd });
		await git(["update-ref", "-d", ref], { cwd });
		return bundle;
	}

	/** Each branch that the Instance released (see `Forge.releaseBranch`), as `owner/name:branch`, in order. */
	readonly released: string[] = [];

	async releaseBranch(repo: RepoRef, branch: string): Promise<void> {
		this.released.push(`${repoFullName(repo)}:${branch}`);
	}

	/** Every push the Instance made, in order. */
	readonly pushes: { readonly repo: string; readonly branch: string; readonly oldSha: string; readonly newSha: string }[] = [];

	async pushCommits(repo: RepoRef, push: PushCommits): Promise<void> {
		const cwd = await this.#bare(repoFullName(repo));
		const current = await git(["rev-parse", "--verify", "-q", `refs/heads/${push.branch}`], { cwd }).catch(() => "");
		if (!current) throw new PushRejected(`no branch ${push.branch}`);
		if (current !== push.oldSha) throw new PushRejected(`${push.branch} is at ${current}, not ${push.oldSha}`);
		const file = join(await this.#root(), `push-${this.#nextId++}.bundle`);
		await writeFile(file, push.bundle);
		await git(["bundle", "unbundle", file], { cwd });
		await rm(file, { force: true });
		if (!(await isAncestor(push.oldSha, push.newSha, { cwd }))) throw new PushRejected("not a fast-forward");
		await git(["update-ref", `refs/heads/${push.branch}`, push.newSha, push.oldSha], { cwd });
		this.notePush(repoFullName(repo), push.branch, push.oldSha, push.newSha);
	}

	/**
	 * Record a push that moved `branch` from `oldSha` to `newSha` in the bare repository, as `pushCommits` or a git push
	 * through the fake GitHub API did. GitHub moves each pull request of the branch to the new head commit.
	 */
	notePush(repo: string, branch: string, oldSha: string, newSha: string): void {
		this.pushes.push({ repo, branch, oldSha, newSha });
		for (const [key, pull] of this.#pulls) {
			if (pull.repo === repo && !pull.fork && pull.headRef === branch) {
				this.#pulls.set(key, { ...pull, headSha: newSha });
			}
		}
		this.#changed();
	}

	/** The folder of the bare repository of `repo` (`owner/name`) and the root folder of every bare repository. */
	async bareRepository(repo: string): Promise<{ path: string; root: string }> {
		return { path: await this.#bare(repo), root: await this.#root() };
	}
}

/** An error as the GitHub client throws it: an HTTP status and a message. For `FakeForge.failNext`. */
export function forgeHttpError(status: number, message: string): Error & { status: number } {
	return Object.assign(new Error(message), { name: "HttpError", status });
}

function parseRepo(fullName: string): RepoRef {
	const [owner, name] = fullName.split("/") as [string, string];
	return { owner, name };
}

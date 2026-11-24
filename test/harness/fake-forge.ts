import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import type {
	CheckRun,
	CreateCheck,
	Forge,
	IssueComment,
	PullRequestDetails,
	RepoPermission,
	PostedReview,
	PostReview,
	PullRequestRef,
	RepoRef,
	ReviewComment,
	UpdateCheck,
} from "../../src/forge/forge.ts";
import { repoFullName } from "../../src/forge/forge.ts";

/** A file of a commit: its text, or a symlink to `symlink`. */
export type FakeFile = string | { readonly symlink: string };

export interface FakePullRequest {
	readonly repo: string;
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly author: string;
	readonly draft: boolean;
	/** The head branch lives in a fork. */
	readonly fork: boolean;
	readonly open: boolean;
	readonly headRef: string;
	readonly headSha: string;
	readonly baseRef: string;
	readonly baseSha: string;
	readonly diff: string;
	/** Every file of the head commit, by path. */
	readonly files: Readonly<Record<string, FakeFile>>;
}

export type HeldOperation = "createCheck" | "updateCheck" | "postReview" | "postComment" | "editComment";

export interface FakeComment extends IssueComment {
	readonly repo: string;
	readonly pullNumber: number;
}

/** The login the fake Forge gives to comments that the Instance posts. */
export const OPEN_SHIP_LOGIN = "open-ship[bot]";
export const REPO_CONFIG_PATH = ".open-ship/config.yml";

export interface FakeCheck extends CheckRun {
	readonly repo: string;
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
export class FakeForge implements Forge {
	readonly #pulls = new Map<string, FakePullRequest>();
	readonly #checks: FakeCheck[] = [];
	readonly #reviews: FakeReview[] = [];
	readonly #files = new Map<string, string>();
	readonly #permissions = new Map<string, RepoPermission>();
	readonly #comments: FakeComment[] = [];
	#nextId = 1;
	#waiters: (() => void)[] = [];
	#holds = new Map<HeldOperation, { reached: () => void; released: Promise<void> }>();

	addPullRequest(pr: Partial<FakePullRequest> & { repo: string; number: number }): FakePullRequest {
		const full: FakePullRequest = {
			title: `Pull request ${pr.number}`,
			body: "",
			author: "octocat",
			draft: false,
			fork: false,
			open: true,
			headRef: `feature-${pr.number}`,
			headSha: `head${pr.number}`.padEnd(40, "0"),
			baseRef: "main",
			baseSha: `base${pr.number}`.padEnd(40, "0"),
			diff: DEFAULT_DIFF,
			files: { "src/sum.ts": DEFAULT_SUM },
			...pr,
		};
		this.#pulls.set(`${pr.repo}#${pr.number}`, full);
		return full;
	}

	/** A new head commit on a pull request, as a push does. The diff stays the same unless `diff` is given. */
	push(pr: FakePullRequest, change: { headSha: string; diff?: string; baseSha?: string }): FakePullRequest {
		return this.addPullRequest({ ...this.#pull({ repo: parseRepo(pr.repo), number: pr.number }), ...change });
	}

	/** Write a file at a ref; `undefined` deletes it. */
	setFile(repo: string, ref: string, path: string, content: string | undefined): void {
		const key = `${repo}@${ref}:${path}`;
		if (content === undefined) this.#files.delete(key);
		else this.#files.set(key, content);
	}

	/** Write `.open-ship/config.yml` at a ref (default `main`). An object is written as YAML. */
	setRepoConfig(repo: string, config: string | Record<string, unknown>, ref = "main"): void {
		this.setFile(repo, ref, REPO_CONFIG_PATH, typeof config === "string" ? config : stringify(config));
	}

	/** Set the permission of a user on a Repo. Users without one have `read`. */
	setPermission(repo: string, login: string, permission: RepoPermission): void {
		this.#permissions.set(`${repo}:${login}`, permission);
	}

	/** Every top-level comment the Instance posted, in posting order, with its latest text. */
	comments(repo?: string, pullNumber?: number): readonly FakeComment[] {
		return this.#comments.filter(
			(c) => (repo === undefined || c.repo === repo) && (pullNumber === undefined || c.pullNumber === pullNumber),
		);
	}

	/** Every check the Instance created, in creation order. */
	checks(repo?: string): readonly FakeCheck[] {
		return this.#checks.filter((c) => repo === undefined || c.repo === repo);
	}

	/** Every review the Instance posted, in posting order. */
	reviews(repo?: string, pullNumber?: number): readonly FakeReview[] {
		return this.#reviews.filter(
			(r) => (repo === undefined || r.repo === repo) && (pullNumber === undefined || r.pullNumber === pullNumber),
		);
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

	async readFile(repo: RepoRef, path: string, ref: string): Promise<string | undefined> {
		return this.#files.get(`${repoFullName(repo)}@${ref}:${path}`);
	}

	async getPullRequest(pr: PullRequestRef): Promise<PullRequestDetails> {
		const { repo: _repo, diff: _diff, ...details } = this.#pull(pr);
		return details;
	}

	async getPermission(repo: RepoRef, login: string): Promise<RepoPermission> {
		return this.#permissions.get(`${repoFullName(repo)}:${login}`) ?? "read";
	}

	async listComments(pr: PullRequestRef): Promise<readonly IssueComment[]> {
		return this.comments(repoFullName(pr.repo), pr.number).map(({ id, author, body }) => ({ id, author, body }));
	}

	async postComment(pr: PullRequestRef, body: string): Promise<IssueComment> {
		const pull = this.#pull(pr);
		const posted: FakeComment = { id: this.#nextId++, repo: pull.repo, pullNumber: pull.number, author: OPEN_SHIP_LOGIN, body };
		this.#comments.push(posted);
		this.#changed();
		await this.#afterWrite("postComment");
		return { id: posted.id, author: posted.author, body };
	}

	async editComment(repo: RepoRef, commentId: number, body: string): Promise<IssueComment> {
		const index = this.#comments.findIndex((c) => c.id === commentId && c.repo === repoFullName(repo));
		if (index < 0) throw new Error(`FakeForge: no comment ${commentId}`);
		const edited: FakeComment = { ...this.#comments[index]!, body };
		this.#comments[index] = edited;
		this.#changed();
		await this.#afterWrite("editComment");
		return { id: edited.id, author: edited.author, body };
	}

	async getPullRequestDiff(pr: PullRequestRef): Promise<string> {
		return this.#pull(pr).diff;
	}

	async downloadCommit(repo: RepoRef, sha: string, destination: string): Promise<void> {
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

	async createCheck(repo: RepoRef, check: CreateCheck): Promise<CheckRun> {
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
		const index = this.#checks.findIndex((c) => c.id === checkId && c.repo === repoFullName(repo));
		if (index < 0) throw new Error(`FakeForge: no check ${checkId}`);
		const updated: FakeCheck = {
			...this.#checks[index]!,
			...(change.status !== undefined && { status: change.status }),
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
		this.#changed();
		await this.#afterWrite("postReview");
		return { id: posted.id, body: posted.body };
	}
}
function parseRepo(fullName: string): RepoRef {
	const [owner, name] = fullName.split("/") as [string, string];
	return { owner, name };
}

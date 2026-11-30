// The GitHub side of the Forge module: outbound calls through the GitHub App's installation tokens. The Instance makes
// them with the App private key, or gets them from a token broker (ADR 0008).
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { App } from "@octokit/app";
import { Octokit } from "@octokit/rest";
import type { GitHubSettings } from "../instance-config/instance-config.ts";
import { git, GitError, gitBytes, isAncestor } from "../git/git.ts";
import type {
	CommentReaction,
	CheckFailure,
	CommitDiff,
	CheckRun,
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
	ReviewThread,
	SubmittedReview,
	SubmittedReviewState,
	UpdateCheck,
} from "./forge.ts";
import { PushRejected, repoFullName } from "./forge.ts";
import { createTokenBroker } from "./token-broker.ts";

/** The commits of a comparison that one request lists, the most that GitHub allows. */
const COMPARE_PAGE = 100;
/** The pages of commits that Open Ship reads of one comparison. A longer range is not known to be linear. */
const MAX_COMPARE_PAGES = 10;

/** The part of GitHub's comparison of two commits that Open Ship reads. */
interface Comparison {
	readonly status: string;
	readonly total_commits: number;
	readonly commits: readonly { readonly parents: readonly unknown[] }[];
}

const PERMISSIONS: readonly Permission[] = ["admin", "maintain", "write", "triage", "read", "none"];
const REVIEW_STATES: Readonly<Record<string, SubmittedReviewState>> = {
	APPROVED: "approved",
	CHANGES_REQUESTED: "changes_requested",
	COMMENTED: "commented",
	DISMISSED: "dismissed",
};
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);
/** The end of a check log that the Steward reads. */
const LOG_TAIL_CHARS = 30_000;
/** The request log line that Octokit writes for a 404 answer. */
const NOT_FOUND_LINE = / - 404 with id /;
/** A mirror gets a `git gc` at most once in this time. */
const MIRROR_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** The git config key in a mirror that records the time of its last `git gc`, in milliseconds since the epoch. */
const MIRROR_GC_KEY = "open-ship.lastgc";

export interface GitHubForgeOptions {
	/** Folder for the bare git mirrors that exports and pushes go through. Put it on the data volume. */
	readonly gitDir?: string;
	/** Folder for temporary files (archives, bundles). Put it on the data volume: the image's root is read-only. */
	readonly tempDir?: string;
	/** Where failed GitHub requests are logged. The default is `console.error`. */
	readonly log?: (message: string) => void;
	/** The time in milliseconds since the epoch, for the daily `git gc` of a mirror. The default is `Date.now`. */
	readonly now?: () => number;
}

/**
 * The holds on the bare mirrors of one Forge. An export or a push holds its mirror shared: they can run at the same
 * time. A `git gc` holds its mirror alone, because it can delete objects that a fetch or an unbundle has written and
 * no ref holds yet. A hold waits for each hold that asked before it, so a gc does not wait for ever behind exports.
 */
function createMirrorHolds() {
	type State = { shared: number; alone: boolean; waiting: { alone: boolean; start: () => void }[] };
	const states = new Map<string, State>();
	return async function hold<T>(path: string, alone: boolean, work: () => Promise<T>): Promise<T> {
		let state = states.get(path);
		if (!state) {
			state = { shared: 0, alone: false, waiting: [] };
			states.set(path, state);
		}
		const s = state;
		const fits = (asksAlone: boolean) => !s.alone && (!asksAlone || s.shared === 0);
		const take = (asksAlone: boolean) => {
			if (asksAlone) s.alone = true;
			else s.shared++;
		};
		if (s.waiting.length === 0 && fits(alone)) take(alone);
		else await new Promise<void>((start) => s.waiting.push({ alone, start }));
		try {
			return await work();
		} finally {
			if (alone) s.alone = false;
			else s.shared--;
			while (s.waiting.length > 0 && fits(s.waiting[0]!.alone)) {
				const next = s.waiting.shift()!;
				take(next.alone);
				next.start();
			}
			if (s.shared === 0 && !s.alone && s.waiting.length === 0) states.delete(path);
		}
	};
}

const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
	repository(owner: $owner, name: $name) {
		pullRequest(number: $number) {
			reviewThreads(first: 100, after: $cursor) {
				pageInfo { hasNextPage endCursor }
				nodes {
					id
					isResolved
					path
					line
					originalLine
					comments(first: 100) { nodes { body author { __typename login } } }
				}
			}
		}
	}
}`;

// Each entry of a merge queue builds on the entries ahead of it, so the merge group of an entry holds its pull request
// and every pull request ahead of it. Reading the queue needs the `merge_queues: read` permission.
const MERGE_QUEUE_QUERY = `query($owner: String!, $name: String!, $branch: String!, $cursor: String) {
	repository(owner: $owner, name: $name) {
		mergeQueue(branch: $branch) {
			entries(first: 100, after: $cursor) {
				pageInfo { hasNextPage endCursor }
				nodes { position headCommit { oid } pullRequest { number } }
			}
		}
	}
}`;

type MergeQueueData = {
	repository: {
		mergeQueue: {
			entries: {
				pageInfo: { hasNextPage: boolean; endCursor: string | null };
				nodes: { position: number; headCommit: { oid: string } | null; pullRequest: { number: number } | null }[];
			};
		} | null;
	} | null;
};

/** The pull request that a merge group branch names: `gh-readonly-queue/main/pr-12-<sha>` names #12. */
function queuedPullRequest(headRef: string): number | undefined {
	const match = /(?:^|\/)pr-(\d+)-[0-9a-f]+$/i.exec(headRef);
	return match ? Number(match[1]) : undefined;
}

const RESOLVE_THREAD_MUTATION = `mutation($threadId: ID!) {
	resolveReviewThread(input: { threadId: $threadId }) { thread { id } }
}`;

const UNRESOLVE_THREAD_MUTATION = `mutation($threadId: ID!) {
	unresolveReviewThread(input: { threadId: $threadId }) { thread { id } }
}`;

type ReviewThreadsData = {
	repository: {
		pullRequest: {
			reviewThreads: {
				pageInfo: { hasNextPage: boolean; endCursor: string | null };
				nodes: {
					id: string;
					isResolved: boolean;
					path: string;
					line: number | null;
					originalLine: number | null;
					comments: { nodes: { body: string; author: { __typename?: string; login: string } | null }[] };
				}[];
			};
		} | null;
	} | null;
};

type CheckRunData = {
	id: number;
	name: string;
	head_sha: string;
	external_id: string | null;
	status: string;
	conclusion: string | null;
	output: { title: string | null; summary: string | null; text: string | null };
};

export function createGitHubForge(settings: GitHubSettings, options: GitHubForgeOptions = {}): Forge {
	const gitDir = options.gitDir ?? join(tmpdir(), "open-ship-forge-git");
	const tempDir = options.tempDir ?? tmpdir();
	const now = options.now ?? Date.now;
	const holdMirror = createMirrorHolds();
	const tempFolder = async (prefix: string) => {
		await mkdir(tempDir, { recursive: true });
		return mkdtemp(join(tempDir, prefix));
	};
	let app: App | undefined;
	const clients = new Map<string, Promise<Octokit>>();
	const log = options.log ?? ((message: string) => console.error(message));
	// Set while a request runs whose 404 answer the Forge turns into a value, such as a missing Review instruction
	// file. That 404 is expected, so it gets no log line.
	const expectedNotFound = new AsyncLocalStorage<true>();
	const requestLog = {
		debug: () => {},
		info: () => {},
		warn: (message: string) => console.warn(message),
		error: (message: string) => {
			if (expectedNotFound.getStore() && NOT_FOUND_LINE.test(message)) return;
			log(message);
		},
	};
	/** Run one request whose 404 answer the caller handles. */
	const notFoundExpected = <T>(request: () => Promise<T>): Promise<T> => expectedNotFound.run(true, request);

	const ClientOctokit = Octokit.defaults({ log: requestLog, ...(settings.baseUrl && { baseUrl: settings.baseUrl }) });
	const broker = settings.tokenBroker && createTokenBroker(settings.tokenBroker);

	function getApp(): App {
		if (settings.tokenBroker) throw new Error("A GitHub App JWT is never made with a token broker");
		app ??= new App({ appId: settings.appId, privateKey: settings.privateKey, Octokit: ClientOctokit });
		return app;
	}

	/**
	 * A client whose each request carries a token from the broker, for the installation of a Repo, or of an account
	 * when `repo` is absent. `auth({ type: "installation" })` gives the token, as on an App installation client.
	 */
	function brokeredClient(owner: string, repo?: string): Octokit {
		const token = () => broker!.token(owner, repo);
		const authStrategy = () => {
			const auth = async () => ({ type: "token", tokenType: "installation", token: await token() });
			auth.hook = async (
				request: { endpoint: { merge(route: unknown, parameters?: unknown): { headers: Record<string, string> } } } & ((o: unknown) => Promise<unknown>),
				route: unknown,
				parameters?: unknown,
			) => {
				const endpoint = request.endpoint.merge(route, parameters);
				endpoint.headers.authorization = `token ${await token()}`;
				return request(endpoint);
			};
			return auth;
		};
		return new ClientOctokit({ authStrategy } as never);
	}

	/** The installation client for a Repo. Installation tokens refresh inside Octokit, or in the token broker client. */
	function client(repo: RepoRef): Promise<Octokit> {
		const key = repoFullName(repo).toLowerCase();
		let found = clients.get(key);
		if (!found) {
			found = (async () => {
				if (broker) return brokeredClient(repo.owner, repo.name);
				const a = getApp();
				const { data } = await a.octokit.request("GET /repos/{owner}/{repo}/installation", {
					owner: repo.owner,
					repo: repo.name,
				});
				return (await a.getInstallationOctokit(data.id)) as unknown as Octokit;
			})();
			found.catch(() => clients.delete(key));
			clients.set(key, found);
		}
		return found;
	}

	/** The installation client for an organization, for calls that are not about one Repo (team members). */
	function orgClient(org: string): Promise<Octokit> {
		const key = `org:${org.toLowerCase()}`;
		let found = clients.get(key);
		if (!found) {
			found = (async () => {
				if (broker) return brokeredClient(org);
				const a = getApp();
				const { data } = await a.octokit.request("GET /orgs/{org}/installation", { org });
				return (await a.getInstallationOctokit(data.id)) as unknown as Octokit;
			})();
			found.catch(() => clients.delete(key));
			clients.set(key, found);
		}
		return found;
	}

	/** One page of GitHub's comparison `base...head`: its status and its commits. */
	async function compare(repo: RepoRef, base: string, head: string, page: { per_page: number; page?: number }): Promise<Comparison> {
		const octokit = await client(repo);
		const { data } = await octokit.rest.repos.compareCommitsWithBasehead({ owner: repo.owner, repo: repo.name, basehead: `${base}...${head}`, ...page });
		return data;
	}

	let appLogin: Promise<string> | undefined;
	/** The login that the GitHub App writes reviews and comments as: `<slug>[bot]`. */
	function ownLogin(): Promise<string> {
		if (!appLogin) {
			const slug = broker
				? broker.appSlug()
				: getApp()
						.octokit.request("GET /app")
						.then(({ data }) => (data as { slug: string }).slug);
			appLogin = slug.then((s) => `${s}[bot]`);
			appLogin.catch(() => {
				appLogin = undefined;
			});
		}
		return appLogin;
	}

	type ReviewData = {
		id: number;
		user: { login: string; type?: string } | null;
		state: string;
		commit_id: string | null;
		body: string | null;
		submitted_at?: string | null;
	};

	function toSubmitted(r: ReviewData, own: string): SubmittedReview | undefined {
		const state = REVIEW_STATES[r.state];
		if (!state) return undefined;
		const author = r.user?.login ?? "";
		return {
			id: r.id,
			author,
			authorIsBot: r.user?.type === "Bot",
			mine: author.toLowerCase() === own.toLowerCase(),
			state,
			commitId: r.commit_id ?? "",
			body: r.body ?? "",
			...(r.submitted_at && { submittedAt: r.submitted_at }),
		};
	}

	/** Environment for host git that sends the installation token as a header, so the token is never on disk. */
	async function gitAuth(repo: RepoRef): Promise<{ url: string; env: Record<string, string> }> {
		const octokit = await client(repo);
		const { token } = (await (octokit as unknown as { auth(o: object): Promise<{ token: string }> }).auth({
			type: "installation",
		})) as { token: string };
		const { data } = await octokit.rest.repos.get({ owner: repo.owner, repo: repo.name });
		const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
		return {
			url: data.clone_url,
			env: {
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "http.extraHeader",
				GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
			},
		};
	}

	/** The folder of the bare mirror of a Repo on the host. */
	function mirrorPath(repo: RepoRef): string {
		return join(gitDir, repo.owner, `${repo.name}.git`);
	}

	/** The bare mirror of a Repo on the host, made when it does not exist. */
	async function mirror(repo: RepoRef): Promise<string> {
		const path = mirrorPath(repo);
		await mkdir(path, { recursive: true });
		await git(["init", "-q", "--bare"], { cwd: path });
		return path;
	}

	/** The output of a check run as GitHub keeps it now. */
	async function currentOutput(octokit: Octokit, repo: RepoRef, checkId: number): Promise<CheckRun["output"]> {
		const { data } = await octokit.rest.checks.get({ owner: repo.owner, repo: repo.name, check_run_id: checkId });
		return toCheck(data as CheckRunData).output;
	}

	function toCheck(data: CheckRunData): CheckRun {
		return {
			id: data.id,
			name: data.name,
			headSha: data.head_sha,
			externalId: data.external_id ?? undefined,
			status: data.status as CheckRun["status"],
			conclusion: (data.conclusion ?? undefined) as CheckRun["conclusion"],
			output: data.output.title
				? { title: data.output.title, summary: data.output.summary ?? "", text: data.output.text ?? undefined }
				: undefined,
		};
	}

	return {
		async getPullRequestDiff(pr: PullRequestRef): Promise<string> {
			const octokit = await client(pr.repo);
			const response = await octokit.rest.pulls.get({
				owner: pr.repo.owner,
				repo: pr.repo.name,
				pull_number: pr.number,
				mediaType: { format: "diff" },
			});
			return response.data as unknown as string;
		},

		async downloadCommit(repo: RepoRef, sha: string, destination: string): Promise<void> {
			const octokit = await client(repo);
			const response = await octokit.rest.repos.downloadTarballArchive({ owner: repo.owner, repo: repo.name, ref: sha });
			const folder = await tempFolder("open-ship-archive-");
			try {
				const archive = join(folder, "commit.tar.gz");
				await writeFile(archive, Buffer.from(response.data as ArrayBuffer));
				// GitHub puts every file under one top folder named after the Repo and commit; strip it.
				await promisify(execFile)("tar", [
					"-xzf",
					archive,
					"-C",
					destination,
					"--strip-components=1",
					"--no-same-owner",
					"--no-same-permissions",
				]);
			} finally {
				await rm(folder, { recursive: true, force: true });
			}
		},

		async findCheck(repo: RepoRef, headSha: string, externalId: string): Promise<CheckRun | undefined> {
			const octokit = await client(repo);
			const runs = await octokit.paginate(octokit.rest.checks.listForRef, {
				owner: repo.owner,
				repo: repo.name,
				ref: headSha,
				filter: "all",
				per_page: 100,
			});
			// updateCheck can add a run with the same external ID; the newest (highest ID) is the one in use.
			const found = runs.filter((r) => r.external_id === externalId).sort((a, b) => b.id - a.id)[0];
			return found ? toCheck(found as CheckRunData) : undefined;
		},

		async listSuiteChecks(repo: RepoRef, suiteId: number): Promise<readonly CheckRun[]> {
			const octokit = await client(repo);
			const runs = await octokit.paginate(octokit.rest.checks.listForSuite, {
				owner: repo.owner,
				repo: repo.name,
				check_suite_id: suiteId,
				filter: "all",
				per_page: 100,
			});
			// updateCheck can add a run with the same external ID; keep only the newest (highest ID) of each.
			const newest = new Map<string, CheckRunData>();
			for (const run of [...runs].sort((a, b) => b.id - a.id) as CheckRunData[]) {
				const key = run.external_id ?? `id:${run.id}`;
				if (!newest.has(key)) newest.set(key, run);
			}
			return [...newest.values()].map(toCheck);
		},

		async createCheck(repo: RepoRef, check: CreateCheck): Promise<CheckRun> {
			const octokit = await client(repo);
			const { data } = await octokit.rest.checks.create({
				owner: repo.owner,
				repo: repo.name,
				name: check.name,
				head_sha: check.headSha,
				external_id: check.externalId,
				status: check.status,
				...(check.conclusion && { conclusion: check.conclusion }),
				...(check.output && { output: check.output }),
			});
			return toCheck(data as CheckRunData);
		},

		async updateCheck(repo: RepoRef, checkId: number, change: UpdateCheck): Promise<CheckRun> {
			const octokit = await client(repo);
			// A change of status only can need the output of the run as it is now (see below). The update clears `text`.
			// A failed read does not stop the update: the new run then gets the output from the answer to the update.
			const before =
				change.status && change.status !== "completed" && !change.output
					? await currentOutput(octokit, repo, checkId).catch(() => undefined)
					: undefined;
			const { data } = await octokit.rest.checks.update({
				owner: repo.owner,
				repo: repo.name,
				check_run_id: checkId,
				...(change.status && { status: change.status }),
				...(change.conclusion && { conclusion: change.conclusion }),
				...(change.output && { output: change.output }),
			});
			if (!change.status || change.status === "completed" || data.status !== "completed") return toCheck(data as CheckRunData);
			// GitHub never moves a completed check run back to queued or in_progress: it keeps the status and conclusion.
			// A new run with the same name, external ID and output takes its place, as the latest run of that name.
			const output = change.output ?? before ?? toCheck(data as CheckRunData).output;
			const { data: next } = await octokit.rest.checks.create({
				owner: repo.owner,
				repo: repo.name,
				name: data.name,
				head_sha: data.head_sha,
				...(data.external_id !== null && { external_id: data.external_id }),
				status: change.status,
				...(output && { output }),
			});
			return toCheck(next as CheckRunData);
		},

		async listReviews(pr: PullRequestRef): Promise<readonly PostedReview[]> {
			const octokit = await client(pr.repo);
			const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
				owner: pr.repo.owner,
				repo: pr.repo.name,
				pull_number: pr.number,
				per_page: 100,
			});
			return reviews.map((r) => ({ id: r.id, body: r.body ?? "" }));
		},

		async postReview(pr: PullRequestRef, review: PostReview): Promise<PostedReview> {
			const octokit = await client(pr.repo);
			const { data } = await octokit.rest.pulls.createReview({
				owner: pr.repo.owner,
				repo: pr.repo.name,
				pull_number: pr.number,
				commit_id: review.commitId,
				body: review.body,
				event: "COMMENT",
				comments: review.comments.map((c) => ({ path: c.path, line: c.line, side: "RIGHT", body: c.body })),
			});
			return { id: data.id, body: data.body ?? "" };
		},

		async getPullRequest(pr: PullRequestRef): Promise<PullRequest> {
			const octokit = await client(pr.repo);
			const { data } = await octokit.rest.pulls.get({ owner: pr.repo.owner, repo: pr.repo.name, pull_number: pr.number });
			return {
				number: data.number,
				title: data.title,
				body: data.body ?? "",
				draft: data.draft === true,
				open: data.state === "open",
				author: data.user?.login ?? "",
				authorIsBot: data.user?.type === "Bot",
				headRef: data.head.ref,
				headSha: data.head.sha,
				// A deleted fork has no head repository; it is still not this Repo.
				headRepo: data.head.repo?.full_name ?? "(deleted fork)",
				baseRef: data.base.ref,
				baseSha: data.base.sha,
				mergeable: data.mergeable ?? null,
				changedFiles: data.changed_files,
				commits: data.commits,
			};
		},

		async getBranchSha(repo: RepoRef, branch: string): Promise<string> {
			const octokit = await client(repo);
			const { data } = await octokit.rest.repos.getBranch({ owner: repo.owner, repo: repo.name, branch });
			return data.commit.sha;
		},

		async getCommitDiff(repo: RepoRef, base: string, head: string): Promise<CommitDiff | undefined> {
			let first: Comparison;
			try {
				first = await notFoundExpected(() => compare(repo, base, head, { per_page: COMPARE_PAGE }));
			} catch (error) {
				// GitHub answers 404 for a commit it does not know, and 422 when the two commits have no common history.
				const status = (error as { status?: number }).status;
				if (status === 404 || status === 422) return undefined;
				throw error;
			}
			// "ahead" and "identical" mean that the history of `head` holds `base`.
			if (first.status !== "ahead" && first.status !== "identical") return undefined;
			let linear = first.commits.every((c) => c.parents.length < 2);
			let listed = first.commits.length;
			for (let page = 2; linear && listed < first.total_commits && page <= MAX_COMPARE_PAGES; page++) {
				const next = await compare(repo, base, head, { per_page: COMPARE_PAGE, page });
				if (next.commits.length === 0) break;
				linear = next.commits.every((c) => c.parents.length < 2);
				listed += next.commits.length;
			}
			const octokit = await client(repo);
			const response = await octokit.rest.repos.compareCommitsWithBasehead({
				owner: repo.owner,
				repo: repo.name,
				basehead: `${base}...${head}`,
				mediaType: { format: "diff" },
			});
			// A range with more commits than Open Ship lists is not known to be linear.
			return { diff: response.data as unknown as string, linear: linear && listed >= first.total_commits };
		},

		async containsCommit(repo: RepoRef, sha: string, commit: string): Promise<boolean> {
			// GitHub compares `commit` (the base of the comparison) with `sha`: "ahead" and "identical" mean that `sha` holds it.
			const { status } = await compare(repo, commit, sha, { per_page: 1 });
			return status === "ahead" || status === "identical";
		},

		async getPermission(repo: RepoRef, login: string): Promise<Permission> {
			const octokit = await client(repo);
			try {
				const { data } = await notFoundExpected(() =>
					octokit.rest.repos.getCollaboratorPermissionLevel({ owner: repo.owner, repo: repo.name, username: login }),
				);
				const role = (data as { role_name?: string }).role_name as Permission | undefined;
				if (role && PERMISSIONS.includes(role)) return role;
				return PERMISSIONS.includes(data.permission as Permission) ? (data.permission as Permission) : "none";
			} catch (error) {
				if ((error as { status?: number }).status === 404) return "none";
				throw error;
			}
		},

		async listCheckFailures(repo: RepoRef, headSha: string): Promise<readonly CheckFailure[]> {
			const octokit = await client(repo);
			const runs = await octokit.paginate(octokit.rest.checks.listForRef, {
				owner: repo.owner,
				repo: repo.name,
				ref: headSha,
				filter: "latest",
				per_page: 100,
			});
			const failures: CheckFailure[] = [];
			for (const run of runs) {
				if (!run.conclusion || !FAILED_CONCLUSIONS.has(run.conclusion)) continue;
				let log = run.output.text ?? "";
				if (run.app?.slug === "github-actions") {
					try {
						const response = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
							owner: repo.owner,
							repo: repo.name,
							job_id: run.id,
						});
						log = String(response.data);
					} catch {
						// The log may have expired; the check output is the fallback.
					}
				}
				failures.push({
					name: run.name,
					summary: run.output.title ?? run.output.summary ?? `${run.name} failed`,
					log: log.length > LOG_TAIL_CHARS ? log.slice(-LOG_TAIL_CHARS) : log,
					// A GitHub Actions check run has the ID of its job.
					...(run.app?.slug === "github-actions" && { jobId: run.id }),
				});
			}
			return failures;
		},

		async rerunJob(repo: RepoRef, jobId: number): Promise<void> {
			const octokit = await client(repo);
			await octokit.rest.actions.reRunJobForWorkflowRun({ owner: repo.owner, repo: repo.name, job_id: jobId });
		},

		async listComments(pr: PullRequestRef): Promise<readonly IssueComment[]> {
			const octokit = await client(pr.repo);
			const comments = await octokit.paginate(octokit.rest.issues.listComments, {
				owner: pr.repo.owner,
				repo: pr.repo.name,
				issue_number: pr.number,
				per_page: 100,
			});
			return comments.map((c) => ({ id: c.id, body: c.body ?? "", author: c.user?.login ?? "" }));
		},

		async postComment(pr: PullRequestRef, body: string): Promise<IssueComment> {
			const octokit = await client(pr.repo);
			const { data } = await octokit.rest.issues.createComment({
				owner: pr.repo.owner,
				repo: pr.repo.name,
				issue_number: pr.number,
				body,
			});
			return { id: data.id, body: data.body ?? "", author: data.user?.login ?? "" };
		},

		async exportBranch(repo: RepoRef, branch: string, sha: string): Promise<Uint8Array> {
			const cwd = await mirror(repo);
			const auth = await gitAuth(repo);
			// The ref stays after the export, so the next fetch of the branch gets only new commits. `releaseBranch` deletes it.
			const remoteRef = `refs/open-ship/remote/${branch}`;
			return holdMirror(cwd, false, async () => {
				await git(["fetch", "-q", "--no-tags", auth.url, `+refs/heads/${branch}:${remoteRef}`], { cwd, env: auth.env });
				if (!(await isAncestor(sha, remoteRef, { cwd }))) throw new Error(`${sha} is not on ${branch}`);
				const ref = `refs/open-ship/export/${sha}`;
				await git(["update-ref", ref, sha], { cwd });
				try {
					return await gitBytes(["bundle", "create", "-q", "-", ref], { cwd });
				} finally {
					await git(["update-ref", "-d", ref], { cwd });
				}
			});
		},

		async releaseBranch(repo: RepoRef, branch: string): Promise<void> {
			const cwd = mirrorPath(repo);
			if (!(await access(cwd).then(() => true, () => false))) return;
			await holdMirror(cwd, true, async () => {
				const remoteRef = `refs/open-ship/remote/${branch}`;
				if (await git(["rev-parse", "--verify", "-q", remoteRef], { cwd }).catch(() => "")) {
					await git(["update-ref", "-d", remoteRef], { cwd });
				}
				const last = Number(await git(["config", "--get", MIRROR_GC_KEY], { cwd }).catch(() => "0"));
				if (now() - last < MIRROR_GC_INTERVAL_MS) return;
				await git(["gc", "-q", "--prune=now"], { cwd });
				await git(["config", MIRROR_GC_KEY, String(now())], { cwd });
			});
		},

		async pushCommits(repo: RepoRef, push: PushCommits): Promise<void> {
			const cwd = await mirror(repo);
			const folder = await tempFolder("open-ship-push-");
			try {
				const file = join(folder, "push.bundle");
				await writeFile(file, push.bundle);
				const auth = await gitAuth(repo);
				// No ref holds the unbundled commits, so a gc must not run between the unbundle and the push.
				await holdMirror(cwd, false, async () => {
					await git(["bundle", "unbundle", file], { cwd });
					if (!(await isAncestor(push.oldSha, push.newSha, { cwd }))) throw new PushRejected("not a fast-forward");
					// A plain push: no --force, no tags. GitHub refuses it when the branch is not an ancestor of newSha.
					await git(["push", "-q", "--no-follow-tags", auth.url, `${push.newSha}:refs/heads/${push.branch}`], {
						cwd,
						env: auth.env,
					});
				});
			} catch (error) {
				if (error instanceof GitError && error.args[0] === "push") throw new PushRejected(error.stderr.trim());
				throw error;
			} finally {
				await rm(folder, { recursive: true, force: true });
			}
		},

		async readFile(repo: RepoRef, path: string, ref: string): Promise<string | undefined> {
			const octokit = await client(repo);
			try {
				const { data } = await notFoundExpected(() =>
					octokit.rest.repos.getContent({ owner: repo.owner, repo: repo.name, path, ref }),
				);
				if (Array.isArray(data) || data.type !== "file" || !("content" in data)) return undefined;
				return Buffer.from(data.content, "base64").toString("utf8");
			} catch (error) {
				if ((error as { status?: number }).status === 404) return undefined;
				throw error;
			}
		},

		async listFiles(repo: RepoRef, ref: string): Promise<readonly string[] | undefined> {
			const octokit = await client(repo);
			const { data } = await octokit.rest.git.getTree({ owner: repo.owner, repo: repo.name, tree_sha: ref, recursive: "true" });
			// GitHub gives a part of a very large tree and marks it truncated.
			if (data.truncated) return undefined;
			return data.tree.filter((entry) => entry.type === "blob" && entry.path !== undefined).map((entry) => entry.path!);
		},

		async replyToReviewComment(pr: PullRequestRef, commentId: number, body: string): Promise<void> {
			const octokit = await client(pr.repo);
			await octokit.rest.pulls.createReplyForReviewComment({
				owner: pr.repo.owner,
				repo: pr.repo.name,
				pull_number: pr.number,
				comment_id: commentId,
				body,
			});
		},

		async listReviewThreads(pr: PullRequestRef): Promise<readonly ReviewThread[]> {
			const octokit = await client(pr.repo);
			const own = (await ownLogin()).toLowerCase();
			// GraphQL gives the login of a GitHub App without the `[bot]` suffix that REST adds.
			const isOwn = (author: { __typename?: string; login: string } | null) =>
				author?.__typename === "Bot" && [author.login.toLowerCase(), `${author.login.toLowerCase()}[bot]`].includes(own);
			const threads: ReviewThread[] = [];
			let cursor: string | null = null;
			do {
				const data: ReviewThreadsData = await octokit.graphql<ReviewThreadsData>(REVIEW_THREADS_QUERY, {
					owner: pr.repo.owner,
					name: pr.repo.name,
					number: pr.number,
					cursor,
				});
				const page = data.repository?.pullRequest?.reviewThreads;
				if (!page) break;
				for (const node of page.nodes) {
					threads.push({
						id: node.id,
						path: node.path,
						line: node.line ?? node.originalLine ?? 0,
						resolved: node.isResolved,
						comments: node.comments.nodes.map((c) => ({ author: c.author?.login ?? "", body: c.body, mine: isOwn(c.author) })),
					});
				}
				cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
			} while (cursor);
			return threads;
		},

		async resolveReviewThread(pr: PullRequestRef, threadId: string): Promise<void> {
			const octokit = await client(pr.repo);
			await octokit.graphql(RESOLVE_THREAD_MUTATION, { threadId });
		},

		async unresolveReviewThread(pr: PullRequestRef, threadId: string): Promise<void> {
			const octokit = await client(pr.repo);
			await octokit.graphql(UNRESOLVE_THREAD_MUTATION, { threadId });
		},

		async listMergeGroupPullRequests(repo: RepoRef, group: MergeGroupRef): Promise<readonly number[]> {
			const octokit = await client(repo);
			const entries: { position: number; headSha: string | undefined; number: number }[] = [];
			let cursor: string | null = null;
			do {
				const data: MergeQueueData = await octokit.graphql<MergeQueueData>(MERGE_QUEUE_QUERY, {
					owner: repo.owner,
					name: repo.name,
					branch: group.baseRef,
					cursor,
				});
				const page = data.repository?.mergeQueue?.entries;
				if (!page) break;
				for (const node of page.nodes) {
					if (node.pullRequest) entries.push({ position: node.position, headSha: node.headCommit?.oid, number: node.pullRequest.number });
				}
				cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
			} while (cursor);
			const named = queuedPullRequest(group.headRef);
			const own = entries.find((e) => e.headSha === group.headSha) ?? entries.find((e) => e.number === named);
			// An entry that already left the queue: only its branch name says which pull request it held.
			if (!own) return named === undefined ? [] : [named];
			return entries
				.filter((e) => e.position <= own.position)
				.sort((a, b) => a.position - b.position)
				.map((e) => e.number);
		},

		async addLabel(pr: PullRequestRef, label: string): Promise<void> {
			const octokit = await client(pr.repo);
			// GitHub makes a label that the Repo does not have yet.
			await octokit.rest.issues.addLabels({ owner: pr.repo.owner, repo: pr.repo.name, issue_number: pr.number, labels: [label] });
		},

		async removeLabel(pr: PullRequestRef, label: string): Promise<void> {
			const octokit = await client(pr.repo);
			try {
				await notFoundExpected(() =>
					octokit.rest.issues.removeLabel({ owner: pr.repo.owner, repo: pr.repo.name, issue_number: pr.number, name: label }),
				);
			} catch (error) {
				// GitHub answers 404 when the label is not on the pull request: it is gone, as asked.
				if ((error as { status?: number }).status === 404) return;
				throw error;
			}
		},

		async addReaction(repo: RepoRef, commentId: number, reaction: CommentReaction): Promise<void> {
			const octokit = await client(repo);
			// GitHub answers 200 with the reaction that exists when the App already reacted the same way.
			await octokit.rest.reactions.createForIssueComment({ owner: repo.owner, repo: repo.name, comment_id: commentId, content: reaction });
		},

		async editComment(repo: RepoRef, commentId: number, body: string): Promise<IssueComment> {
			const octokit = await client(repo);
			const { data } = await octokit.rest.issues.updateComment({
				owner: repo.owner,
				repo: repo.name,
				comment_id: commentId,
				body,
			});
			return { id: data.id, body: data.body ?? "", author: data.user?.login ?? "" };
		},

		async getDefaultBranch(repo: RepoRef): Promise<string> {
			const octokit = await client(repo);
			const { data } = await octokit.rest.repos.get({ owner: repo.owner, repo: repo.name });
			return data.default_branch;
		},

		async listSubmittedReviews(pr: PullRequestRef): Promise<readonly SubmittedReview[]> {
			const octokit = await client(pr.repo);
			const own = await ownLogin();
			const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
				owner: pr.repo.owner,
				repo: pr.repo.name,
				pull_number: pr.number,
				per_page: 100,
			});
			return reviews.map((r) => toSubmitted(r as ReviewData, own)).filter((r) => r !== undefined);
		},

		async postApproval(pr: PullRequestRef, approval: PostApproval): Promise<SubmittedReview> {
			const octokit = await client(pr.repo);
			const { data } = await octokit.rest.pulls.createReview({
				owner: pr.repo.owner,
				repo: pr.repo.name,
				pull_number: pr.number,
				commit_id: approval.commitId,
				body: approval.body,
				event: "APPROVE",
			});
			const own = await ownLogin();
			return toSubmitted(data as ReviewData, own) ?? {
				id: data.id,
				author: own,
				authorIsBot: true,
				mine: true,
				state: "approved",
				commitId: approval.commitId,
				body: approval.body,
			};
		},

		async dismissReview(pr: PullRequestRef, reviewId: number, message: string): Promise<void> {
			const octokit = await client(pr.repo);
			await octokit.rest.pulls.dismissReview({
				owner: pr.repo.owner,
				repo: pr.repo.name,
				pull_number: pr.number,
				review_id: reviewId,
				message,
			});
		},

		async listOpenPullRequests(repo: RepoRef): Promise<readonly OpenPullRequest[]> {
			const octokit = await client(repo);
			const pulls = await octokit.paginate(octokit.rest.pulls.list, { owner: repo.owner, repo: repo.name, state: "open", per_page: 100 });
			return pulls.map((p) => ({ number: p.number, headSha: p.head.sha })).sort((a, b) => a.number - b.number);
		},

		async listOpenPullRequestsWithHead(repo: RepoRef, sha: string): Promise<readonly number[]> {
			const octokit = await client(repo);
			// GitHub also lists pull requests that only contain the commit, and merged ones; keep the open ones it heads.
			const pulls = await octokit.paginate(octokit.rest.repos.listPullRequestsAssociatedWithCommit, {
				owner: repo.owner,
				repo: repo.name,
				commit_sha: sha,
				per_page: 100,
			});
			const full = repoFullName(repo).toLowerCase();
			return pulls
				.filter((p) => p.state === "open" && p.head.sha === sha && p.base.repo.full_name.toLowerCase() === full)
				.map((p) => p.number);
		},

		async listCommitAuthors(pr: PullRequestRef): Promise<readonly string[]> {
			const octokit = await client(pr.repo);
			const commits = await octokit.paginate(octokit.rest.pulls.listCommits, {
				owner: pr.repo.owner,
				repo: pr.repo.name,
				pull_number: pr.number,
				per_page: 100,
			});
			const logins = new Set<string>();
			for (const c of commits) {
				if (c.author?.login) logins.add(c.author.login);
				if (c.committer?.login && c.committer.login !== "web-flow") logins.add(c.committer.login);
			}
			return [...logins];
		},

		async listTeamMembers(org: string, team: string): Promise<readonly string[]> {
			const octokit = await orgClient(org);
			try {
				const members = await notFoundExpected(() =>
					octokit.paginate(octokit.rest.teams.listMembersInOrg, { org, team_slug: team, per_page: 100 }),
				);
				return members.map((m) => m.login);
			} catch (error) {
				if ((error as { status?: number }).status === 404) return [];
				throw error;
			}
		},
	};
}

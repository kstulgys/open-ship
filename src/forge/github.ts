// The GitHub side of the Forge module: outbound calls through the GitHub App's installation tokens.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { App } from "@octokit/app";
import { Octokit } from "@octokit/rest";
import type { GitHubSettings } from "../instance-config/instance-config.ts";
import type {
	CheckRun,
	CreateCheck,
	Forge,
	IssueComment,
	PostedReview,
	PostReview,
	PullRequestDetails,
	PullRequestRef,
	RepoPermission,
	RepoRef,
	UpdateCheck,
} from "./forge.ts";
import { repoFullName } from "./forge.ts";
import { toPullRequestInfo } from "./webhooks.ts";

const PERMISSIONS: readonly RepoPermission[] = ["admin", "maintain", "write", "triage", "read", "none"];

function isNotFound(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { status?: number }).status === 404;
}

function toComment(data: { id: number; body?: string | null; user?: { login: string } | null }): IssueComment {
	return { id: data.id, author: data.user?.login ?? "", body: data.body ?? "" };
}

type CheckRunData = {
	id: number;
	name: string;
	head_sha: string;
	external_id: string | null;
	status: string;
	conclusion: string | null;
	output: { title: string | null; summary: string | null; text: string | null };
};

export function createGitHubForge(settings: GitHubSettings): Forge {
	let app: App | undefined;
	const clients = new Map<string, Promise<Octokit>>();

	function getApp(): App {
		app ??= new App({
			appId: settings.appId,
			privateKey: settings.privateKey,
			Octokit: settings.baseUrl ? Octokit.defaults({ baseUrl: settings.baseUrl }) : Octokit,
		});
		return app;
	}

	/** The installation client for a Repo. Installation tokens refresh inside Octokit. */
	function client(repo: RepoRef): Promise<Octokit> {
		const key = repoFullName(repo).toLowerCase();
		let found = clients.get(key);
		if (!found) {
			found = (async () => {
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
			const folder = await mkdtemp(join(tmpdir(), "open-ship-archive-"));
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
			const found = runs.find((r) => r.external_id === externalId);
			return found ? toCheck(found as CheckRunData) : undefined;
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
			const { data } = await octokit.rest.checks.update({
				owner: repo.owner,
				repo: repo.name,
				check_run_id: checkId,
				...(change.status && { status: change.status }),
				...(change.conclusion && { conclusion: change.conclusion }),
				...(change.output && { output: change.output }),
			});
			return toCheck(data as CheckRunData);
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

		async readFile(repo: RepoRef, path: string, ref: string): Promise<string | undefined> {
			const octokit = await client(repo);
			try {
				const { data } = await octokit.rest.repos.getContent({ owner: repo.owner, repo: repo.name, path, ref });
				if (Array.isArray(data) || data.type !== "file" || !("content" in data)) return undefined;
				return Buffer.from(data.content, "base64").toString("utf8");
			} catch (error) {
				if (isNotFound(error)) return undefined;
				throw error;
			}
		},

		async getPullRequest(pr: PullRequestRef): Promise<PullRequestDetails> {
			const octokit = await client(pr.repo);
			const { data } = await octokit.rest.pulls.get({ owner: pr.repo.owner, repo: pr.repo.name, pull_number: pr.number });
			return { ...toPullRequestInfo(data as Record<string, any>), open: data.state === "open" };
		},

		async getPermission(repo: RepoRef, login: string): Promise<RepoPermission> {
			const octokit = await client(repo);
			try {
				const { data } = await octokit.rest.repos.getCollaboratorPermissionLevel({
					owner: repo.owner,
					repo: repo.name,
					username: login,
				});
				const level = (data as { role_name?: string }).role_name ?? data.permission;
				return PERMISSIONS.find((p) => p === level) ?? (data.permission as RepoPermission);
			} catch (error) {
				if (isNotFound(error)) return "none";
				throw error;
			}
		},

		async listComments(pr: PullRequestRef): Promise<readonly IssueComment[]> {
			const octokit = await client(pr.repo);
			const comments = await octokit.paginate(octokit.rest.issues.listComments, {
				owner: pr.repo.owner,
				repo: pr.repo.name,
				issue_number: pr.number,
				per_page: 100,
			});
			return comments.map(toComment);
		},

		async postComment(pr: PullRequestRef, body: string): Promise<IssueComment> {
			const octokit = await client(pr.repo);
			const { data } = await octokit.rest.issues.createComment({
				owner: pr.repo.owner,
				repo: pr.repo.name,
				issue_number: pr.number,
				body,
			});
			return toComment(data);
		},

		async editComment(repo: RepoRef, commentId: number, body: string): Promise<IssueComment> {
			const octokit = await client(repo);
			const { data } = await octokit.rest.issues.updateComment({
				owner: repo.owner,
				repo: repo.name,
				comment_id: commentId,
				body,
			});
			return toComment(data);
		},
	};
}

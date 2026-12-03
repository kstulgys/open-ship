// Contract tests: the GitHub Forge against real GitHub, on a scratch Repo. Opt-in and local only (never GitHub Actions).
// Run: OPEN_SHIP_GITHUB_CONTRACT=1 OPEN_SHIP_CONTRACT_PRIVATE_KEY="<PEM or base64 of PEM>" bun run test test/github-contract.test.ts
// The test opens a pull request on a new branch, then closes it, deletes the branch and deletes the comments it wrote.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "@octokit/app";
import { Octokit } from "@octokit/rest";
import { sign } from "@octokit/webhooks-methods";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Forge, PullRequestRef, RepoRef } from "../src/forge/forge.ts";
import { createGitHubForge } from "../src/forge/github.ts";
import { readWebhook, type ForgeEvent } from "../src/forge/webhooks.ts";
import { STEWARD_WORKING_LABEL } from "../src/steward/steward.ts";

const ENABLED = process.env.OPEN_SHIP_GITHUB_CONTRACT === "1";
const APP_ID = process.env.OPEN_SHIP_CONTRACT_APP_ID ?? "5941680";
const REPO_NAME = process.env.OPEN_SHIP_CONTRACT_REPO ?? "kstulgys/open-ship-contract";
/** The scratch Repo's App sends its webhooks to no receiver, so the test signs each delivered payload with its own secret. */
const WEBHOOK_SECRET = "open-ship-contract";
const SLOW = 120_000;
/** Optional: a user token (not the App). With it, the test checks that a thread that a person starts is not `mine`. */
const USER_TOKEN = process.env.OPEN_SHIP_CONTRACT_USER_TOKEN ?? "";
/**
 * Optional: the ID of a failed GitHub Actions job in the scratch Repo, from a workflow job that always fails. With it, the
 * test runs that job again, which starts a GitHub Actions run in the scratch Repo.
 */
const ACTIONS_JOB = Number(process.env.OPEN_SHIP_CONTRACT_ACTIONS_JOB ?? "0");

/** The private key as PEM. The variable holds the PEM or a base64 copy of it. */
function privateKey(): string {
	const value = (process.env.OPEN_SHIP_CONTRACT_PRIVATE_KEY ?? "").trim();
	if (!value) throw new Error("Set OPEN_SHIP_CONTRACT_PRIVATE_KEY to the GitHub App private key (PEM or base64 of PEM).");
	return value.includes("-----BEGIN") ? value : Buffer.from(value, "base64").toString("utf8");
}

async function eventually<T>(what: string, read: () => Promise<T | undefined>, timeoutMs = 90_000): Promise<T> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (value !== undefined) return value;
		if (Date.now() > end) throw new Error(`Timed out: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 3_000));
	}
}

describe.skipIf(!ENABLED)("GitHub Forge contract (real GitHub)", () => {
	const [owner, name] = REPO_NAME.split("/") as [string, string];
	const repo: RepoRef = { owner, name };
	const stamp = `${Date.now()}`;
	const branch = `open-ship-contract/${stamp}`;
	const path = `contract/${stamp}.txt`;
	let folder: string;
	let app: App;
	let octokit: Octokit;
	let forge: Forge;
	let pr: PullRequestRef;
	let headSha: string;
	let baseSha: string;
	let branchCreated = false;
	const issueComments: number[] = [];

	beforeAll(async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-contract-"));
		const key = privateKey();
		// As the Instance builds it (src/cli.ts).
		forge = createGitHubForge(
			{ appId: APP_ID, privateKey: key, webhookSecret: WEBHOOK_SECRET, baseUrl: undefined },
			{ gitDir: join(folder, "forge-git"), tempDir: join(folder, "tmp") },
		);
		// A second client for what the Forge does not do: set up the pull request and clean up after the test.
		app = new App({ appId: APP_ID, privateKey: key, Octokit });
		const { data } = await app.octokit.request("GET /repos/{owner}/{repo}/installation", { owner, repo: name });
		octokit = (await app.getInstallationOctokit(data.id)) as unknown as Octokit;

		const base = await forge.getDefaultBranch(repo);
		const { data: baseRef } = await octokit.rest.git.getRef({ owner, repo: name, ref: `heads/${base}` });
		baseSha = baseRef.object.sha;
		await octokit.rest.git.createRef({ owner, repo: name, ref: `refs/heads/${branch}`, sha: baseSha });
		branchCreated = true;
		const { data: file } = await octokit.rest.repos.createOrUpdateFileContents({
			owner,
			repo: name,
			path,
			branch,
			message: "Add a file for the Open Ship contract test",
			content: Buffer.from("line 1\nline 2\nline 3\n").toString("base64"),
		});
		headSha = file.commit.sha!;
		const { data: pull } = await octokit.rest.pulls.create({
			owner,
			repo: name,
			head: branch,
			base,
			title: `Open Ship contract test ${stamp}`,
			body: "The Open Ship contract test opened this pull request. It closes it when it ends.",
		});
		pr = { repo, number: pull.number };
	}, SLOW);

	afterAll(async () => {
		const attempts: Promise<unknown>[] = [];
		if (pr) {
			const reviewComments = await octokit.paginate(octokit.rest.pulls.listReviewComments, {
				owner,
				repo: name,
				pull_number: pr.number,
				per_page: 100,
			});
			for (const c of reviewComments) attempts.push(octokit.rest.pulls.deleteReviewComment({ owner, repo: name, comment_id: c.id }));
			for (const id of issueComments) attempts.push(octokit.rest.issues.deleteComment({ owner, repo: name, comment_id: id }));
			attempts.push(octokit.rest.pulls.update({ owner, repo: name, pull_number: pr.number, state: "closed" }));
		}
		await Promise.allSettled(attempts);
		if (branchCreated) await octokit.rest.git.deleteRef({ owner, repo: name, ref: `heads/${branch}` }).catch(() => undefined);
		if (folder) await rm(folder, { recursive: true, force: true });
	}, SLOW);

	it("reads the commit that a branch with a slash in its name points at", async () => {
		expect(await forge.getBranchSha(repo, branch)).toBe(headSha);
	});

	it("reads the diff from a commit to a later one, and none from a commit to an earlier one", async () => {
		expect((await forge.getCommitDiff(repo, baseSha, headSha))?.diff).toContain(`+++ b/${path}`);
		expect(await forge.getCommitDiff(repo, headSha, baseSha)).toBeUndefined();
	}, SLOW);

	it("lists the files of a head commit, with the file that the commit adds", async () => {
		const files = await forge.listFiles(repo, headSha);
		expect(files).toContain(path);
		expect(files).not.toContain("contract");
	}, SLOW);

	it("lists the open pull requests of the Repo with their head commits", async () => {
		expect(await forge.listOpenPullRequests(repo)).toContainEqual({ number: pr.number, headSha });
	});

	it("parses the push delivery of a commit, with the paths that the commit adds", async () => {
		const event = await eventually("the push delivery", async () => {
			const { data: list } = await app.octokit.request("GET /app/hook/deliveries", { per_page: 50 });
			for (const d of list.filter((d) => d.event === "push")) {
				const { data: one } = await app.octokit.request("GET /app/hook/deliveries/{delivery_id}", { delivery_id: d.id as number });
				const payload = one.request.payload as { after?: string } | null;
				if (payload?.after !== headSha) continue;
				const raw = JSON.stringify(payload);
				const result = await readWebhook(
					WEBHOOK_SECRET,
					{ "x-hub-signature-256": await sign(WEBHOOK_SECRET, raw), "x-github-delivery": d.guid, "x-github-event": d.event },
					raw,
				);
				if (!result.ok) throw new Error(result.reason);
				return result.event;
			}
			return undefined;
		});
		expect(event).toMatchObject({ kind: "push", repo: { owner, name }, branch, files: [path] });
	}, SLOW);

	it("counts the changed files and commits of a pull request, and finds it by its head commit", async () => {
		const pull = await forge.getPullRequest(pr);
		expect(pull).toMatchObject({ changedFiles: 1, commits: 1, headSha, fork: false });
		expect(await forge.listOpenPullRequestsWithHead(repo, headSha)).toEqual([pr.number]);
	}, SLOW);

	it("lists a review thread, replies in it, resolves it and opens it again", async () => {
		await forge.postReview(pr, {
			commitId: headSha,
			body: "Open Ship contract test review",
			comments: [{ path, line: 2, body: "A finding on line 2" }],
		});

		const [thread] = await forge.listReviewThreads(pr);
		expect(thread).toMatchObject({ path, line: 2, resolved: false });
		expect(thread!.comments.map((c) => c.body)).toEqual(["A finding on line 2"]);
		// A Review follows up only a thread whose first comment is `mine` (src/review/continuity.ts).
		expect(thread!.comments.map((c) => c.mine)).toEqual([true]);

		// The Steward gets the first comment's ID from the pull_request_review_comment webhook.
		const [first] = await octokit.paginate(octokit.rest.pulls.listReviewComments, {
			owner,
			repo: name,
			pull_number: pr.number,
			per_page: 100,
		});
		await forge.replyToReviewComment(pr, first!.id, "A reply from the Steward");
		const [replied] = await forge.listReviewThreads(pr);
		expect(replied!.id).toBe(thread!.id);
		expect(replied!.comments.map((c) => c.body)).toEqual(["A finding on line 2", "A reply from the Steward"]);
		expect(replied!.comments.map((c) => c.mine)).toEqual([true, true]);

		await forge.resolveReviewThread(pr, thread!.id);
		await forge.resolveReviewThread(pr, thread!.id);
		const [resolved] = await forge.listReviewThreads(pr);
		expect(resolved!.resolved).toBe(true);

		// A Classifier with the findings tool opens its own resolved Finding again.
		await forge.unresolveReviewThread(pr, thread!.id);
		await forge.unresolveReviewThread(pr, thread!.id);
		const [reopened] = await forge.listReviewThreads(pr);
		expect(reopened!.resolved).toBe(false);
	}, SLOW);

	it.skipIf(!USER_TOKEN)("does not mark a thread that a person starts as mine", async () => {
		const user = new Octokit({ auth: USER_TOKEN });
		const { data: comment } = await user.rest.pulls.createReviewComment({
			owner,
			repo: name,
			pull_number: pr.number,
			commit_id: headSha,
			path,
			line: 3,
			body: "A comment from a person on line 3",
		});
		try {
			const threads = await forge.listReviewThreads(pr);
			const thread = threads.find((t) => t.comments[0]?.body === "A comment from a person on line 3");
			expect(thread).toMatchObject({ path, line: 3 });
			expect(thread!.comments.map((c) => c.mine)).toEqual([false]);
			expect(thread!.comments[0]!.author.toLowerCase()).toBe(comment.user.login.toLowerCase());
		} finally {
			await user.rest.pulls.deleteReviewComment({ owner, repo: name, comment_id: comment.id }).catch(() => undefined);
		}
	}, SLOW);

	it("moves a completed Check back to in_progress", async () => {
		const externalId = `contract/${stamp}`;
		const check = await forge.createCheck(repo, {
			name: "Open Ship contract",
			headSha,
			externalId,
			status: "completed",
			conclusion: "failure",
			output: { title: "Held", summary: "The contract test completed this Check." },
		});
		expect(check).toMatchObject({ status: "completed", conclusion: "failure" });

		const moved = await forge.updateCheck(repo, check.id, {
			status: "in_progress",
			output: { title: "Waiting", summary: "The contract test moved this Check back to in_progress." },
		});
		expect(moved).toMatchObject({ status: "in_progress", conclusion: undefined, output: { title: "Waiting" } });
		// GitHub's lists of check runs can show the old run for a few seconds.
		const found = await eventually("the new run in the list", async () => {
			const run = await forge.findCheck(repo, headSha, externalId);
			return run?.id === moved.id ? run : undefined;
		});
		expect(found).toMatchObject({ status: "in_progress", conclusion: undefined });
		await eventually("the old run leaves the check failures", async () =>
			(await forge.listCheckFailures(repo, headSha)).some((f) => f.name === "Open Ship contract") ? undefined : true,
		);

		await forge.updateCheck(repo, moved.id, { status: "completed", conclusion: "neutral" });
	}, SLOW);

	it("gives no job to run again for a failed check that GitHub Actions did not run", async () => {
		await forge.createCheck(repo, {
			name: "Open Ship contract not Actions",
			headSha,
			externalId: `contract/${stamp}/not-actions`,
			status: "completed",
			conclusion: "failure",
			output: { title: "Failed", summary: "The contract test failed this Check." },
		});
		const failure = await eventually("the failed check in the list", async () =>
			(await forge.listCheckFailures(repo, headSha)).find((f) => f.name === "Open Ship contract not Actions"),
		);
		expect(failure.jobId).toBeUndefined();
	}, SLOW);

	it.skipIf(!ACTIONS_JOB)("runs a failed GitHub Actions job again", async () => {
		const { data: job } = await octokit.rest.actions.getJobForWorkflowRun({ owner, repo: name, job_id: ACTIONS_JOB });
		const failure = (await forge.listCheckFailures(repo, job.head_sha)).find((f) => f.name === job.name);
		expect(failure?.jobId).toEqual(expect.any(Number));
		const { data: before } = await octokit.rest.actions.getWorkflowRun({ owner, repo: name, run_id: job.run_id });

		await forge.rerunJob(repo, failure!.jobId!);

		await eventually("a new attempt of the workflow run", async () => {
			const { data: run } = await octokit.rest.actions.getWorkflowRun({ owner, repo: name, run_id: job.run_id });
			return (run.run_attempt ?? 1) > (before.run_attempt ?? 1) ? run : undefined;
		});
	}, SLOW);

	it("keeps the output and the external ID when only the status of a completed Check changes", async () => {
		const externalId = `contract/${stamp}/status-only`;
		const check = await forge.createCheck(repo, {
			name: "Open Ship contract status only",
			headSha,
			externalId,
			status: "completed",
			conclusion: "failure",
			output: { title: "Held", summary: "The contract test completed this Check.", text: "Details" },
		});

		const moved = await forge.updateCheck(repo, check.id, { status: "in_progress" });
		expect(moved).toMatchObject({ status: "in_progress", output: { title: "Held", text: "Details" } });
		// GitHub's list of check runs can show the old run for a few seconds.
		const found = await eventually("the new run in the list", async () => {
			const run = await forge.findCheck(repo, headSha, externalId);
			return run?.id === moved.id ? run : undefined;
		});
		expect(found).toMatchObject({ output: { title: "Held", text: "Details" } });

		await forge.updateCheck(repo, moved.id, { status: "completed", conclusion: "neutral" });
	}, SLOW);

	it("adds and removes a label, each twice, and GitHub sends the App's label change with a Bot sender", async () => {
		const label = STEWARD_WORKING_LABEL;
		const onPullRequest = async () =>
			(await octokit.rest.issues.listLabelsOnIssue({ owner, repo: name, issue_number: pr.number })).data.map((l) => l.name);

		// GitHub makes the label in the Repo when it is missing; adding it again does nothing.
		await forge.addLabel(pr, label);
		await forge.addLabel(pr, label);
		expect(await onPullRequest()).toEqual([label]);

		// The Steward ignores label changes with a Bot sender, so its own label does not start a session.
		const labeled = await eventually("the pull_request.labeled delivery", async () => {
			const { data: list } = await app.octokit.request("GET /app/hook/deliveries", { per_page: 50 });
			for (const d of list.filter((d) => d.event === "pull_request" && d.action === "labeled")) {
				const { data: one } = await app.octokit.request("GET /app/hook/deliveries/{delivery_id}", { delivery_id: d.id as number });
				const payload = one.request.payload as { pull_request?: { number?: number }; label?: { name?: string } } | null;
				if (payload?.pull_request?.number !== pr.number || payload.label?.name !== label) continue;
				const raw = JSON.stringify(payload);
				const result = await readWebhook(
					WEBHOOK_SECRET,
					{ "x-hub-signature-256": await sign(WEBHOOK_SECRET, raw), "x-github-delivery": d.guid, "x-github-event": d.event },
					raw,
				);
				if (!result.ok) throw new Error(result.reason);
				return result.event;
			}
			return undefined;
		});
		expect(labeled).toMatchObject({ kind: "pull_request.labeled", label, sender: { isBot: true } });

		// GitHub answers 404 when the label is not on the pull request; the Forge takes that as done.
		await forge.removeLabel(pr, label);
		await forge.removeLabel(pr, label);
		expect(await onPullRequest()).toEqual([]);
	}, SLOW);

	it("parses the check_run.rerequested delivery that the re-run button sends", async () => {
		const externalId = `${owner}/${name}#${pr.number}/review/${headSha}`;
		const check = await forge.createCheck(repo, {
			name: "Open Ship contract re-run",
			headSha,
			externalId,
			status: "completed",
			conclusion: "neutral",
			output: { title: "Done", summary: "The contract test asks GitHub to re-run this Check." },
		});
		// The API call does what the re-run button does; the sender is then the App, not a person.
		await octokit.request("POST /repos/{owner}/{repo}/check-runs/{check_run_id}/rerequest", { owner, repo: name, check_run_id: check.id });

		const event = await eventually("the check_run.rerequested delivery", async () => {
			const { data: list } = await app.octokit.request("GET /app/hook/deliveries", { per_page: 50 });
			for (const d of list.filter((d) => d.event === "check_run" && d.action === "rerequested")) {
				const { data: one } = await app.octokit.request("GET /app/hook/deliveries/{delivery_id}", { delivery_id: d.id as number });
				const payload = one.request.payload as { check_run?: { id?: number } } | null;
				if (payload?.check_run?.id !== check.id) continue;
				const raw = JSON.stringify(payload);
				const result = await readWebhook(
					WEBHOOK_SECRET,
					{ "x-hub-signature-256": await sign(WEBHOOK_SECRET, raw), "x-github-delivery": d.guid, "x-github-event": d.event },
					raw,
				);
				if (!result.ok) throw new Error(result.reason);
				return result.event;
			}
			return undefined;
		});
		expect(event).toMatchObject({
			kind: "check_run.rerequested",
			repo: { owner, name },
			checkId: check.id,
			name: "Open Ship contract re-run",
			externalId,
			headSha,
			pullRequests: [pr.number],
			sender: { isBot: true },
		});
	}, SLOW);

	it("lists the checks of the App's check suite, and parses the check_suite.rerequested delivery of \"Re-run all checks\"", async () => {
		const externalId = `${owner}/${name}#${pr.number}/approvals/${headSha}`;
		const check = await forge.createCheck(repo, {
			name: "Open Ship contract suite re-run",
			headSha,
			externalId,
			status: "completed",
			conclusion: "neutral",
			output: { title: "Done", summary: "The contract test asks GitHub to re-run the check suite of this Check." },
		});
		const { data } = await octokit.rest.checks.get({ owner, repo: name, check_run_id: check.id });
		const suiteId = Number(data.check_suite?.id);
		expect((await forge.listSuiteChecks(repo, suiteId)).map((c) => c.externalId)).toContain(externalId);

		// The API call does what the "Re-run all checks" button does; the sender is then the App, not a person.
		await octokit.request("POST /repos/{owner}/{repo}/check-suites/{check_suite_id}/rerequest", { owner, repo: name, check_suite_id: suiteId });

		const event = await eventually("the check_suite.rerequested delivery", async () => {
			const { data: list } = await app.octokit.request("GET /app/hook/deliveries", { per_page: 50 });
			for (const d of list.filter((d) => d.event === "check_suite" && d.action === "rerequested")) {
				const { data: one } = await app.octokit.request("GET /app/hook/deliveries/{delivery_id}", { delivery_id: d.id as number });
				const payload = one.request.payload as { check_suite?: { id?: number } } | null;
				if (payload?.check_suite?.id !== suiteId) continue;
				const raw = JSON.stringify(payload);
				const result = await readWebhook(
					WEBHOOK_SECRET,
					{ "x-hub-signature-256": await sign(WEBHOOK_SECRET, raw), "x-github-delivery": d.guid, "x-github-event": d.event },
					raw,
				);
				if (!result.ok) throw new Error(result.reason);
				return result.event;
			}
			return undefined;
		});
		expect(event).toMatchObject({
			kind: "check_suite.rerequested",
			repo: { owner, name },
			suiteId,
			headSha,
			pullRequests: [pr.number],
			sender: { isBot: true },
		});
	}, SLOW);

	it("adds the eyes and confused reactions to a comment, each twice, and GitHub keeps one of each from the App", async () => {
		const comment = await forge.postComment(pr, "A comment for the reaction contract test");
		issueComments.push(comment.id);

		// GitHub answers 200 with the reaction that exists when the App adds the same reaction again.
		await forge.addReaction(repo, comment.id, "eyes");
		await forge.addReaction(repo, comment.id, "eyes");
		await forge.addReaction(repo, comment.id, "confused");
		await forge.addReaction(repo, comment.id, "confused");

		const { data: reactions } = await octokit.rest.reactions.listForIssueComment({ owner, repo: name, comment_id: comment.id });
		expect(reactions.map((r) => ({ content: r.content, user: r.user?.login })).sort((a, b) => a.content.localeCompare(b.content))).toEqual([
			{ content: "confused", user: comment.author },
			{ content: "eyes", user: comment.author },
		]);
	}, SLOW);

	it("parses the issue_comment.edited and .deleted deliveries that GitHub sends", async () => {
		const comment = await forge.postComment(pr, "First text");
		issueComments.push(comment.id);
		const delivered = async (action: string): Promise<ForgeEvent> =>
			eventually(`the issue_comment.${action} delivery`, async () => {
				const { data: list } = await app.octokit.request("GET /app/hook/deliveries", { per_page: 50 });
				// Delivery IDs pass 2^53, so Octokit parses them as bigint; pass them on as they are.
				for (const d of list.filter((d) => d.event === "issue_comment" && d.action === action)) {
					const { data: one } = await app.octokit.request("GET /app/hook/deliveries/{delivery_id}", { delivery_id: d.id as number });
					const payload = one.request.payload as { comment?: { id?: number } } | null;
					if (payload?.comment?.id !== comment.id) continue;
					const raw = JSON.stringify(payload);
					const result = await readWebhook(
						WEBHOOK_SECRET,
						{ "x-hub-signature-256": await sign(WEBHOOK_SECRET, raw), "x-github-delivery": d.guid, "x-github-event": d.event },
						raw,
					);
					if (!result.ok) throw new Error(result.reason);
					return result.event;
				}
				return undefined;
			});

		await forge.editComment(repo, comment.id, "Second text");
		// GitHub drops the edited delivery when the comment is gone before it sends it: delete only after it arrives.
		expect(await delivered("edited")).toMatchObject({
			kind: "issue_comment.edited",
			repo: { owner, name },
			number: pr.number,
			isPullRequest: true,
			comment: { id: comment.id, body: "Second text", author: comment.author, authorIsBot: true },
			previousBody: "First text",
		});

		await octokit.rest.issues.deleteComment({ owner, repo: name, comment_id: comment.id });
		issueComments.splice(issueComments.indexOf(comment.id), 1);
		expect(await delivered("deleted")).toMatchObject({
			kind: "issue_comment.deleted",
			repo: { owner, name },
			number: pr.number,
			isPullRequest: true,
			comment: { id: comment.id, body: "Second text" },
			previousBody: "Second text",
		});
	}, SLOW);

	// Not covered against real GitHub: the merge_group delivery and the merge queue read of
	// `listMergeGroupPullRequests`. GitHub offers merge queues only on Repos that an organization owns, and the
	// scratch Repo (`kstulgys/open-ship-contract`) belongs to a personal account. The Instance tests send a
	// merge_group payload in the shape of GitHub's webhook documentation (test/harness/webhooks.ts). Move the scratch
	// Repo to an organization, turn on a merge queue for its default branch, and write this case.
	it.todo("parses the merge_group.checks_requested delivery and lists the pull requests of the merge group");
});

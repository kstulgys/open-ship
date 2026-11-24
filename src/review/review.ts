// The Review engine. In this first version a Review runs one general Lens on the diff and posts what it finds:
// one inline comment per Finding, a summary in the review body, and an "Open Ship Review" Check that ends neutral.
import { createHash } from "node:crypto";
import { arr, int, obj, str } from "@earendil-works/pi-schema";
import { defineAgentOutput, defineWorkflow, type DurableRuntime, type StartRunResult } from "../durable/durable.ts";
import type { Forge, PullRequestRef, RepoRef } from "../forge/forge.ts";
import type { PullRequestInfo } from "../forge/webhooks.ts";
import type { ReviewLevel } from "../repo-config/repo-config.ts";

export const REVIEW_CHECK_NAME = "Open Ship Review";

export type Finding = { path: string; line: number; body: string };

const LensFindings = defineAgentOutput<{ findings: Finding[] }>({
	name: "submit_findings",
	description:
		"Submit every Finding of this review, then stop. Call it exactly once, at the end. Submit an empty list when you find nothing.",
	parameters: obj({
		findings: arr(
			obj({
				path: str({ description: "File path relative to the repository root, as in the diff" }),
				line: int({ description: "Line number in the new version of the file" }),
				body: str({ description: "The problem, what triggers it, and a fix, in a few sentences" }),
			}),
		),
	}),
});

const GENERAL_LENS = `You are a careful code reviewer. You review one pull request diff and report real problems: bugs, wrong logic, unsafe input handling, broken edge cases and changes that break callers.

Report a Finding only when you can point at a changed line in the new version of a file. For each Finding, say what the problem is, what triggers it, and how to fix it, in a few sentences. Do not report style preferences.

When you are done, call submit_findings once with every Finding.`;

type ReviewInput = {
	owner: string;
	repo: string;
	number: number;
	title: string;
	body: string;
	headSha: string;
	level: ReviewLevel;
	/** Reuse the last Review of the pull request when the diff is the same. */
	reuse: boolean;
};

type CheckText = { title: string; summary: string; text?: string };

/** The last finished Review of a pull request, kept as a record. */
type LastReview = { headSha: string; diffHash: string; output: CheckText };

type ReviewState = {
	checkId: number | null;
	findings: Finding[] | null;
	diffHash: string | null;
	reused: LastReview | null;
};

export interface ReviewRequest {
	readonly repo: RepoRef;
	readonly pullRequest: PullRequestInfo;
	readonly deliveryId: string;
	readonly level: ReviewLevel;
	/**
	 * `automatic`: an event that the Repo config or a subscription turns into a Review; at most one Review per head
	 * commit. `command`: a person asked; a new Review starts when no Review of the head commit is running.
	 */
	readonly trigger: "automatic" | "command";
}

export interface ReviewEngine {
	readonly workflows: readonly ReturnType<typeof defineWorkflow<any, any>>[];
	readonly outputs: readonly (typeof LensFindings)[];
	start(runtime: DurableRuntime, request: ReviewRequest): Promise<StartRunResult>;
}

export function reviewRunName(repo: RepoRef, number: number, headSha: string): string {
	return `${repo.owner}/${repo.name}#${number}/review/${headSha}`;
}

export function createReviewEngine(forge: Forge): ReviewEngine {
	const review = defineWorkflow<ReviewInput, ReviewState>({
		name: "openship.review",
		version: 1,
		start: "start",
		initial: () => ({ checkId: null, findings: null, diffHash: null, reused: null }),
		steps: {
			async start(input, state, run) {
				const repo = { owner: input.owner, name: input.repo };
				const check =
					(await forge.findCheck(repo, input.headSha, run.runName)) ??
					(await forge.createCheck(repo, {
						name: REVIEW_CHECK_NAME,
						headSha: input.headSha,
						externalId: run.runName,
						status: "in_progress",
						output: {
							title: `Reviewing (${levelName(input.level)})`,
							summary: `Open Ship is reviewing this commit at the ${levelName(input.level)} Review level.`,
						},
					}));
				return { next: "find", state: { ...state, checkId: check.id } };
			},

			async find(input, state, run) {
				const pr: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
				const diff = await forge.getPullRequestDiff(pr);
				const diffHash = hashDiff(diff);
				if (input.reuse) {
					const last = (await run.readRecord(lastReviewKey(pr))) as LastReview | null;
					if (last && last.diffHash === diffHash && last.headSha !== input.headSha) {
						return { next: "post", state: { ...state, diffHash, reused: last } };
					}
				}
				const result = await run.agent("lens/general", {
					role: "lens",
					instructions: GENERAL_LENS,
					prompt: lensPrompt(input, diff),
					output: LensFindings,
				});
				return { next: "post", state: { ...state, diffHash, findings: result?.findings ?? null } };
			},

			async post(input, state, run) {
				const repo = { owner: input.owner, name: input.repo };
				const pr: PullRequestRef = { repo, number: input.number };
				if (state.reused) {
					const commit = state.reused.headSha.slice(0, 7);
					if (state.checkId !== null) {
						await forge.updateCheck(repo, state.checkId, {
							status: "completed",
							conclusion: "neutral",
							output: {
								title: `Same diff as ${commit}: earlier Review reused`,
								summary: `The diff did not change since ${commit}, so Open Ship reused that Review.\n\n${state.reused.output.summary}`,
								...(state.reused.output.text !== undefined && { text: state.reused.output.text }),
							},
						});
					}
					return { done: true };
				}
				const findings = state.findings;
				if (findings !== null) {
					const marker = `<!-- open-ship-run: ${run.runName} -->`;
					const posted = (await forge.listReviews(pr)).some((r) => r.body.includes(marker));
					if (!posted) {
						await forge.postReview(pr, {
							commitId: input.headSha,
							body: `${reviewSummary(findings, input.headSha)}\n\n${marker}`,
							comments: findings.map((f) => ({ path: f.path, line: f.line, body: f.body })),
						});
					}
				}
				const output = checkOutput(findings);
				if (state.checkId !== null) {
					await forge.updateCheck(repo, state.checkId, { status: "completed", conclusion: "neutral", output });
				}
				if (findings !== null && state.diffHash !== null) {
					const last: LastReview = { headSha: input.headSha, diffHash: state.diffHash, output };
					await run.writeRecord(lastReviewKey(pr), last);
				}
				return { done: true };
			},
		},
	});

	return {
		workflows: [review],
		outputs: [LensFindings],
		start(runtime, request) {
			const { repo, pullRequest: pr } = request;
			return runtime.startRun(review, {
				name: reviewRunName(repo, pr.number, pr.headSha),
				requestId: `${request.deliveryId}/review`,
				again: request.trigger === "command" ? "when-idle" : "never",
				input: {
					owner: repo.owner,
					repo: repo.name,
					number: pr.number,
					title: pr.title,
					body: pr.body,
					headSha: pr.headSha,
					level: request.level,
					reuse: request.trigger === "automatic",
				},
			});
		},
	};
}

function lastReviewKey(pr: PullRequestRef): string {
	return `${pr.repo.owner}/${pr.repo.name}#${pr.number}/last-review`;
}

/**
 * A hash of what the diff changes. Index lines and hunk line numbers are left out, so an empty commit or a clean
 * rebase gives the same hash.
 */
function hashDiff(diff: string): string {
	const lines = diff
		.split("\n")
		.filter((line) => !line.startsWith("index "))
		.map((line) => (line.startsWith("@@") ? line.replace(/^@@ [^@]* @@/, "@@") : line));
	return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function levelName(level: ReviewLevel): string {
	return level[0]!.toUpperCase() + level.slice(1);
}

function lensPrompt(input: ReviewInput, diff: string): string {
	return [
		`Review pull request #${input.number}: ${input.title}`,
		input.body ? `\nDescription:\n${input.body}` : "",
		`\nDiff:\n\`\`\`diff\n${diff}\n\`\`\``,
	].join("\n");
}

function countFindings(n: number): string {
	return n === 1 ? "1 finding" : `${n} findings`;
}

function reviewSummary(findings: readonly Finding[], headSha: string): string {
	const commit = headSha.slice(0, 7);
	return findings.length === 0
		? `**Open Ship Review**: no findings in ${commit}.`
		: `**Open Ship Review**: ${countFindings(findings.length)} in ${commit}. Each one is an inline comment.`;
}

function checkOutput(findings: readonly Finding[] | null): { title: string; summary: string } {
	if (findings === null) {
		return { title: "Review did not finish", summary: "The Lens ended without a result. No Findings were posted." };
	}
	if (findings.length === 0) return { title: "No findings", summary: "Open Ship found no problems in this commit." };
	const list = findings.map((f) => `- \`${f.path}:${f.line}\` ${f.body.split("\n")[0]}`).join("\n");
	const title = countFindings(findings.length);
	return { title: title[0]!.toUpperCase() + title.slice(1), summary: list };
}

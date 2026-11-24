// The Review engine. A Review has four steps. Find: the Lenses of the Review level run in parallel as subagents,
// each with the diff and a read-only checkout of the head commit. Verify: a verifier subagent tries to disprove each
// Candidate finding. Rank: Findings get their final Severity and an order. Post: inline comments, a summary in the
// review body, and an "Open Ship Review" Check that always ends neutral.
import { createHash } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { arr, int, obj, oneOf, str } from "@earendil-works/pi-schema";
import { defineAgentOutput, defineWorkflow, type DurableRuntime, type StartRunResult } from "../durable/durable.ts";
import type { Forge, PullRequestRef, RepoRef } from "../forge/forge.ts";
import type { PullRequestInfo } from "../forge/webhooks.ts";
import type { ModelRoleName, ReviewLevel } from "../instance-config/instance-config.ts";
import { commentableLines, fileDiff } from "./diff.ts";
import {
	type Candidate,
	checkOutput,
	type Finding,
	inlineComment,
	type LensFinding,
	mergeDuplicates,
	reviewBody,
	SEVERITIES,
	type Severity,
	sortFindings,
} from "./findings.ts";
import { LEVEL_LENSES, lensInstructions, VERIFIER_INSTRUCTIONS } from "./lenses.ts";

export const REVIEW_CHECK_NAME = "Open Ship Review";

export type { Finding, Severity } from "./findings.ts";

const LensFindings = defineAgentOutput<{ findings: LensFinding[] }>({
	name: "submit_findings",
	description:
		"Submit every Candidate finding of this Lens, then stop. Call it exactly once, at the end. Submit an empty list when you find nothing.",
	parameters: obj({
		findings: arr(
			obj({
				path: str({ description: "File path relative to the repository root" }),
				line: int({ description: "Line number in the new version of the file" }),
				severity: oneOf(SEVERITIES, { description: "important, nit or pre_existing" }),
				body: str({ description: "What the problem is, what triggers it, and how to fix it, in a few sentences" }),
			}),
		),
	}),
});

type Verdict = { verdict: "confirmed" | "disproved"; severity: Severity; reason: string };

const VerifierVerdict = defineAgentOutput<Verdict>({
	name: "submit_verdict",
	description: "Submit your verdict on the Candidate finding, then stop. Call it exactly once.",
	parameters: obj({
		verdict: oneOf(["confirmed", "disproved"] as const, {
			description: "disproved when the code shows the finding is wrong; otherwise confirmed",
		}),
		severity: oneOf(SEVERITIES, { description: "important, nit or pre_existing" }),
		reason: str({ description: "One sentence that says why" }),
	}),
});

type ReviewInput = {
	owner: string;
	repo: string;
	number: number;
	title: string;
	body: string;
	headSha: string;
	level: ReviewLevel;
};

type ReviewState = {
	checkId: number | null;
	checkout: string | null;
	/** `null` until the find step ends, and after it when no Lens gave a result. */
	candidates: Candidate[] | null;
	/** `null` when the Review has no result. */
	findings: Finding[] | null;
};

export interface ReviewRequest {
	readonly repo: RepoRef;
	readonly pullRequest: PullRequestInfo;
	readonly deliveryId: string;
	/** The Review level for this Run. Default: the level of the engine options. */
	readonly level?: ReviewLevel;
}

export interface ReviewEngineOptions {
	/** Folder for the read-only checkouts of head commits. Each Review removes its own when it ends. */
	readonly checkoutDir: string;
	/** The Review level when a request names none. */
	readonly level: ReviewLevel;
	/** The Model roles the Instance config maps. The verifier roles fall back to the next one that is mapped. */
	readonly roles: ReadonlySet<ModelRoleName>;
}

export interface ReviewEngine {
	readonly workflows: readonly ReturnType<typeof defineWorkflow<any, any>>[];
	readonly outputs: readonly (typeof LensFindings | typeof VerifierVerdict)[];
	start(runtime: DurableRuntime, request: ReviewRequest): Promise<StartRunResult>;
}

export function reviewRunName(repo: RepoRef, number: number, headSha: string): string {
	return `${repo.owner}/${repo.name}#${number}/review/${headSha}`;
}

export function createReviewEngine(forge: Forge, options: ReviewEngineOptions): ReviewEngine {
	function verifierRole(level: ReviewLevel): ModelRoleName {
		if (level === "deep" && options.roles.has("deep_verifier")) return "deep_verifier";
		return options.roles.has("verifier") ? "verifier" : "lens";
	}

	const review = defineWorkflow<ReviewInput, ReviewState>({
		name: "openship.review",
		version: 2,
		start: "start",
		initial: () => ({ checkId: null, checkout: null, candidates: null, findings: null }),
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
						output: { title: "Reviewing", summary: "Open Ship is reviewing this commit." },
					}));
				return { next: "checkout", state: { ...state, checkId: check.id } };
			},

			async checkout(input, state, run) {
				const folder = join(options.checkoutDir, createHash("sha256").update(run.runName).digest("hex").slice(0, 24));
				const ready = `${folder}.ready`;
				if (!(await exists(ready))) {
					await rm(folder, { recursive: true, force: true });
					await mkdir(folder, { recursive: true });
					await forge.downloadCommit({ owner: input.owner, name: input.repo }, input.headSha, folder);
					await writeFile(ready, input.headSha);
				}
				return { next: "find", state: { ...state, checkout: folder } };
			},

			async find(input, state, run) {
				const pr: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
				const diff = await forge.getPullRequestDiff(pr);
				const reports = await Promise.all(
					LEVEL_LENSES[input.level].map(async (lens) => {
						const result = await run.agent(`lens/${lens}`, {
							role: "lens",
							instructions: lensInstructions(lens),
							prompt: lensPrompt(input, diff),
							output: LensFindings,
							checkout: state.checkout ?? undefined,
							maxTurns: 40,
						});
						return result ? { lens, findings: result.findings } : undefined;
					}),
				);
				const answered = reports.filter((r) => r !== undefined);
				if (answered.length === 0) return { next: "post", state: { ...state, candidates: null, findings: null } };
				return { next: "verify", state: { ...state, candidates: mergeDuplicates(answered) } };
			},

			async verify(input, state, run) {
				const candidates = state.candidates ?? [];
				const pr: PullRequestRef = { repo: { owner: input.owner, name: input.repo }, number: input.number };
				const diff = await forge.getPullRequestDiff(pr);
				const role = verifierRole(input.level);
				// Quick verifies only Important Candidate findings; Standard and Deep verify all of them.
				const verdicts = await Promise.all(
					candidates.map((candidate, index) =>
						input.level === "quick" && candidate.severity !== "important"
							? undefined
							: run.agent(`verify/${index}`, {
									role,
									instructions: VERIFIER_INSTRUCTIONS,
									prompt: verifierPrompt(input, candidate, diff),
									output: VerifierVerdict,
									checkout: state.checkout ?? undefined,
									maxTurns: 30,
								}),
					),
				);
				// A verifier that gives no verdict did not disprove the Candidate finding, so it stays.
				const lines = commentableLines(diff);
				const kept: Finding[] = [];
				candidates.forEach((candidate, index) => {
					const verdict = verdicts[index];
					if (verdict?.verdict === "disproved") return;
					kept.push({
						path: candidate.path,
						line: candidate.line,
						severity: verdict?.severity ?? candidate.severity,
						body: candidate.body,
						inline: lines.get(candidate.path)?.has(candidate.line) ?? false,
					});
				});
				return { next: "post", state: { ...state, findings: sortFindings(kept) } };
			},

			async post(input, state, run) {
				const repo = { owner: input.owner, name: input.repo };
				const pr: PullRequestRef = { repo, number: input.number };
				const findings = state.findings;
				if (findings !== null) {
					const marker = `<!-- open-ship-run: ${run.runName} -->`;
					const posted = (await forge.listReviews(pr)).some((r) => r.body.includes(marker));
					if (!posted) {
						await forge.postReview(pr, {
							commitId: input.headSha,
							body: `${reviewBody(findings, input.headSha)}\n\n${marker}`,
							comments: findings
								.filter((f) => f.inline)
								.map((f) => ({ path: f.path, line: f.line, body: inlineComment(f) })),
						});
					}
				}
				if (state.checkId !== null) {
					await forge.updateCheck(repo, state.checkId, {
						status: "completed",
						conclusion: "neutral",
						output: checkOutput(findings, input.headSha),
					});
				}
				if (state.checkout !== null) {
					await rm(state.checkout, { recursive: true, force: true });
					await rm(`${state.checkout}.ready`, { force: true });
				}
				return { done: true };
			},
		},
	});

	return {
		workflows: [review],
		outputs: [LensFindings, VerifierVerdict],
		start(runtime, request) {
			const { repo, pullRequest: pr } = request;
			return runtime.startRun(review, {
				name: reviewRunName(repo, pr.number, pr.headSha),
				requestId: request.deliveryId,
				input: {
					owner: repo.owner,
					repo: repo.name,
					number: pr.number,
					title: pr.title,
					body: pr.body,
					headSha: pr.headSha,
					level: request.level ?? options.level,
				},
			});
		},
	};
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

function lensPrompt(input: ReviewInput, diff: string): string {
	return [
		`Review pull request #${input.number}: ${input.title}`,
		input.body ? `\nDescription:\n${input.body}` : "",
		`\nDiff:\n\`\`\`diff\n${diff}\n\`\`\``,
	].join("\n");
}

function verifierPrompt(input: ReviewInput, candidate: Candidate, diff: string): string {
	const { path, line, severity, body } = candidate;
	const section = fileDiff(diff, path);
	return [
		`Pull request #${input.number}: ${input.title}`,
		`\nCandidate finding:\n\`\`\`json\n${JSON.stringify({ path, line, severity, body }, null, 2)}\n\`\`\``,
		section ? `\nDiff of ${path}:\n\`\`\`diff\n${section}\n\`\`\`` : `\nThe diff does not change ${path}.`,
	].join("\n");
}

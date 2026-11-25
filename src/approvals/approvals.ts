// The Approvals engine. Each pull request event and each submitted review starts one Approvals Run. The Run reads
// the Policy from the default branch, gathers the pull request facts, evaluates, and writes the result: the
// "Open Ship Approvals" Check, an approving review when the Policy allows it, and the dismissal of Open Ship's earlier
// approvals that no longer hold. A pull request that changes the Policy also gets a comment that lists its errors.
//
// Runs of one pull request evaluate one at a time, so the last evaluation reads the latest Forge state. Every write
// first looks for what an earlier attempt wrote, so a Run that resumes after a restart writes nothing twice.
import { defineWorkflow, type DurableRuntime, type StartRunResult } from "../durable/durable.ts";
import { diffFiles } from "../forge/diff.ts";
import type { StewardEvent } from "../steward/steward.ts";
import { canWrite, type Forge, type Permission, type PullRequestRef, type RepoRef, type SubmittedReview } from "../forge/forge.ts";
import { breaksPolicyResult, type CheckResult, evaluatePolicy, type Person, type PullRequestFacts, unusablePolicyResult } from "./evaluate.ts";
import { type CodeReviewResult, readCodeReview, type RequestReview } from "./code-review.ts";
import { type ClassifierName, type ClassifierValue, CODE_REVIEW } from "./conditions.ts";
import { parsePolicy, POLICY_PATH, rawPolicyMode } from "./policy.ts";

export const APPROVALS_CHECK_NAME = "Open Ship Approvals";

const POLICY_COMMENT_MARKER = "<!-- open-ship-policy-check -->";
const APPROVAL_MARKER = "<!-- open-ship-approval -->";
const RESULTS_MARKER = "<!-- open-ship-approvals-results -->";

type ApprovalsInput = { owner: string; repo: string; number: number; headSha: string };

export interface ApprovalsRequest {
	readonly repo: RepoRef;
	readonly number: number;
	readonly headSha: string;
	readonly deliveryId: string;
}

export interface ApprovalsEngineOptions {
	/** Start a Review of a head commit, for a Policy that reads `open-ship/code_review`. */
	readonly requestReview?: RequestReview;
	/** Send an event to the running Steward session of a pull request, if one runs. */
	readonly wakeSteward?: (pr: PullRequestRef, requestId: string, event: StewardEvent) => Promise<unknown>;
}

export function createApprovalsEngine(forge: Forge, options: ApprovalsEngineOptions = {}) {
	const requestReview: RequestReview = options.requestReview ?? (async () => false);
	const queues = new Map<string, Promise<void>>();

	/** Run `work` after every earlier evaluation of the same pull request. */
	async function oneAtATime(key: string, work: () => Promise<void>): Promise<void> {
		const before = queues.get(key) ?? Promise.resolve();
		const mine = before.catch(() => undefined).then(work);
		const tail = mine.catch(() => undefined);
		queues.set(key, tail);
		try {
			await mine;
		} finally {
			if (queues.get(key) === tail) queues.delete(key);
		}
	}

	const workflow = defineWorkflow<ApprovalsInput, null>({
		name: "openship.approvals",
		version: 1,
		start: "evaluate",
		initial: () => null,
		steps: {
			async evaluate(input) {
				await oneAtATime(`${input.owner}/${input.repo}#${input.number}`, () => evaluate(input));
				return { done: true };
			},
		},
	});

	async function evaluate(input: ApprovalsInput): Promise<void> {
		const repo: RepoRef = { owner: input.owner, name: input.repo };
		const ref: PullRequestRef = { repo, number: input.number };
		const pr = await forge.getPullRequest(ref);
		// A later push has its own Run; this commit's result no longer matters.
		if (!pr.open || pr.headSha !== input.headSha) return;
		const files = diffFiles(await forge.getPullRequestDiff(ref));

		let headErrors: readonly string[] = [];
		if (files.some((f) => f.path === POLICY_PATH || f.oldPath === POLICY_PATH)) {
			const text = await forge.readFile(repo, POLICY_PATH, pr.headSha);
			if (text !== undefined) {
				const parsed = parsePolicy(text);
				headErrors = parsed.ok ? [] : parsed.errors;
				await commentOnPolicy(ref, pr.headSha, headErrors);
			}
		}

		// The rules that apply are the ones on the default branch, never the pull request's own.
		const defaultBranch = await forge.getDefaultBranch(repo);
		const text = await forge.readFile(repo, POLICY_PATH, defaultBranch);
		if (text === undefined) return;
		const policy = parsePolicy(text);
		const reviews = await forge.listSubmittedReviews(ref);

		let result: CheckResult;
		let wake: CodeReviewResult | undefined;
		if (!policy.ok) result = unusablePolicyResult(rawPolicyMode(text), policy.errors);
		else if (headErrors.length > 0) result = breaksPolicyResult(policy.policy.mode, headErrors);
		else {
			let codeReview: Promise<CodeReviewResult> | undefined;
			const classifier = async (name: ClassifierName): Promise<ClassifierValue> => {
				if (name !== CODE_REVIEW) return "error";
				codeReview ??= readCodeReview(forge, ref, pr.headSha, requestReview);
				return (await codeReview).value;
			};
			const facts = await gatherFacts(
				ref,
				{ author: pr.author, authorIsBot: pr.authorIsBot, headSha: pr.headSha, baseRef: pr.baseRef },
				files,
				reviews,
				classifier,
			);
			result = await evaluatePolicy(policy.policy, facts);
			if (policy.policy.mode === "enforce" && codeReview && result.classifiers.get(CODE_REVIEW) === "fail" && result.conclusion !== "success") {
				// The Check waits on an open Important Finding when a passing Review would change its result.
				const passing = await evaluatePolicy(policy.policy, {
					...facts,
					classifier: async (name) => (name === CODE_REVIEW ? "pass" : classifier(name)),
				});
				if (passing.title !== result.title || passing.conclusion !== result.conclusion) wake = await codeReview;
			}
		}

		await writeApproval(ref, pr.headSha, result.approve, reviews);
		await writeResults(ref, pr.headSha, result);
		await writeCheck(repo, ref, pr.headSha, result);
		if (wake) await wakeSteward(ref, pr.headSha, result.title, wake);
	}

	async function gatherFacts(
		ref: PullRequestRef,
		pr: { author: string; authorIsBot: boolean; headSha: string; baseRef: string },
		files: PullRequestFacts["files"],
		reviews: readonly SubmittedReview[],
		classifier: PullRequestFacts["classifier"],
	): Promise<PullRequestFacts> {
		const permissions = new Map<string, Promise<Permission>>();
		const permission = (login: string) => {
			const key = login.toLowerCase();
			let found = permissions.get(key);
			if (!found) permissions.set(key, (found = forge.getPermission(ref.repo, login)));
			return found;
		};
		const teams = new Map<string, Promise<ReadonlySet<string>>>();
		const members = (org: string, team: string) => {
			const key = `${org}/${team}`.toLowerCase();
			let found = teams.get(key);
			if (!found) {
				found = forge.listTeamMembers(org, team).then((logins) => new Set(logins.map((l) => l.toLowerCase())));
				teams.set(key, found);
			}
			return found;
		};

		const opener: Person = { login: pr.author, isBot: pr.authorIsBot };
		const authors = new Set([pr.author, ...(await forge.listCommitAuthors(ref))].map((l) => l.toLowerCase()));

		// The latest approving or change-requesting review of each person decides; comments do not change it.
		const latest = new Map<string, SubmittedReview>();
		for (const review of reviews) {
			if (review.mine || review.state === "commented") continue;
			latest.set(review.author.toLowerCase(), review);
		}
		const approvers: Person[] = [];
		const changesRequestedBy: string[] = [];
		for (const review of latest.values()) {
			const counts = review.authorIsBot || canWrite(await permission(review.author));
			if (!counts) continue;
			if (review.state === "approved" && review.commitId === pr.headSha) {
				approvers.push({ login: review.author, isBot: review.authorIsBot });
			} else if (review.state === "changes_requested") changesRequestedBy.push(review.author);
		}
		// `pr/approved_by` holds the people who approved; an author or a bot never counts there.
		const approvedBy = approvers.filter((a) => !a.isBot && !authors.has(a.login.toLowerCase()));
		// A person with write access who opens a pull request fills one Seat, unless a People list excludes the authors.
		if (
			!opener.isBot &&
			!approvers.some((a) => a.login.toLowerCase() === opener.login.toLowerCase()) &&
			canWrite(await permission(opener.login))
		) {
			approvers.push(opener);
		}
		return {
			files,
			opener,
			authors,
			approvers,
			changesRequestedBy,
			members,
			baseRef: pr.baseRef,
			approvedBy,
			classifier,
		};
	}

	/** Keep exactly one approval of Open Ship, on the head commit, when the result approves; dismiss every other one. */
	async function writeApproval(ref: PullRequestRef, headSha: string, approve: boolean, reviews: readonly SubmittedReview[]): Promise<void> {
		const active = reviews.filter((r) => r.mine && r.state === "approved");
		for (const review of active) {
			if (approve && review.commitId === headSha) continue;
			const message =
				review.commitId === headSha
					? "The Policy no longer lets Open Ship approve this pull request."
					: `A new commit was pushed. Open Ship approved ${review.commitId.slice(0, 7)} only.`;
			await forge.dismissReview(ref, review.id, message);
		}
		if (approve && !active.some((r) => r.commitId === headSha)) {
			await forge.postApproval(ref, {
				commitId: headSha,
				body: `Open Ship approves ${headSha.slice(0, 7)}: every Rule of the Policy that applies lets Open Ship approve, and every Seat is filled.\n\n${APPROVAL_MARKER}`,
			});
		}
	}

	async function writeCheck(repo: RepoRef, ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void> {
		const externalId = `${repo.owner}/${repo.name}#${ref.number}/approvals/${headSha}`;
		const output = { title: result.title, summary: result.summary };
		const existing = await forge.findCheck(repo, headSha, externalId);
		if (!existing) {
			await forge.createCheck(repo, {
				name: APPROVALS_CHECK_NAME,
				headSha,
				externalId,
				status: result.status,
				...(result.conclusion && { conclusion: result.conclusion }),
				output,
			});
			return;
		}
		await forge.updateCheck(repo, existing.id, {
			status: result.status,
			...(result.conclusion && { conclusion: result.conclusion }),
			output,
		});
	}

	/**
	 * Wake the Steward session of the pull request, if one runs, to fix the open Important Findings that hold the
	 * Check. It wakes once per head commit, however often the Policy is evaluated.
	 */
	async function wakeSteward(ref: PullRequestRef, headSha: string, title: string, review: CodeReviewResult): Promise<void> {
		if (!options.wakeSteward) return;
		const short = headSha.slice(0, 7);
		const items =
			review.openFindings.length > 0
				? review.openFindings.map((f) => `- \`${f.path}:${f.line}\`: ${f.body}`)
				: [`- The Review of ${short} reports Important Findings: see the "Open Ship Review" Check.`];
		const text = [
			`The "${APPROVALS_CHECK_NAME}" Check on ${short} reads "${title}". It waits on the Review: \`${CODE_REVIEW}\` is fail while an Important Finding is open. Fix these Important Findings, so that the next Review passes:`,
			"",
			...items,
		].join("\n");
		const requestId = `${ref.repo.owner}/${ref.repo.name}#${ref.number}/approvals-wake/${headSha}`;
		await options.wakeSteward(ref, requestId, { type: "approvals", text });
	}

	/**
	 * Keep one results comment on a pull request whose Policy reads a Classifier: the Check title, each Classifier
	 * result and the Policy state. Each evaluation edits it in place. A pull request whose Policy reads no Classifier
	 * gets none, but a comment that exists is kept up to date.
	 */
	async function writeResults(ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void> {
		const existing = (await forge.listComments(ref)).find((c) => c.body.includes(RESULTS_MARKER));
		if (!existing && result.classifiers.size === 0) return;
		const body = [`**Open Ship Approvals** for ${headSha.slice(0, 7)}: ${result.title}`, "", result.summary, "", RESULTS_MARKER].join("\n");
		if (!existing) await forge.postComment(ref, body);
		else if (existing.body !== body) await forge.editComment(ref.repo, existing.id, body);
	}

	/** List the errors of the Policy that a pull request changes, in one comment that later pushes edit in place. */
	async function commentOnPolicy(ref: PullRequestRef, headSha: string, errors: readonly string[]): Promise<void> {
		const existing = (await forge.listComments(ref)).find((c) => c.body.includes(POLICY_COMMENT_MARKER));
		const short = headSha.slice(0, 7);
		let body: string;
		if (errors.length > 0) {
			const count = errors.length === 1 ? "1 error" : `${errors.length} errors`;
			body = [
				`**Open Ship**: \`${POLICY_PATH}\` in this pull request has ${count} (at ${short}). The Policy on the default branch stays in force until a valid one is merged.`,
				"",
				...errors.map((e) => `- ${e}`),
				"",
				POLICY_COMMENT_MARKER,
			].join("\n");
		} else {
			if (!existing) return;
			body = `**Open Ship**: \`${POLICY_PATH}\` in this pull request is valid (at ${short}).\n\n${POLICY_COMMENT_MARKER}`;
		}
		if (!existing) await forge.postComment(ref, body);
		else if (existing.body !== body) await forge.editComment(ref.repo, existing.id, body);
	}

	return {
		workflows: [workflow],
		/**
		 * Evaluate the Policy again after a Review of a head commit ended, when the Policy on the default branch reads
		 * the Review. Other Repos get no Approvals Run.
		 */
		async afterReview(runtime: DurableRuntime, pr: PullRequestRef, headSha: string, runName: string): Promise<StartRunResult | undefined> {
			const text = await forge.readFile(pr.repo, POLICY_PATH, await forge.getDefaultBranch(pr.repo));
			if (text === undefined || !text.includes(CODE_REVIEW)) return undefined;
			return this.start(runtime, { repo: pr.repo, number: pr.number, headSha, deliveryId: `${runName}/done` });
		},
		start(runtime: DurableRuntime, request: ApprovalsRequest): Promise<StartRunResult> {
			const { repo } = request;
			return runtime.startRun(workflow, {
				name: `${repo.owner}/${repo.name}#${request.number}/approvals/${request.headSha}/${request.deliveryId}`,
				requestId: `${request.deliveryId}/approvals`,
				input: { owner: repo.owner, repo: repo.name, number: request.number, headSha: request.headSha },
			});
		},
	};
}

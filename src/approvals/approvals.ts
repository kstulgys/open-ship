// The Approvals engine. Each pull request event and each submitted review starts one Approvals Run. The Run reads
// the Policy from the default branch, gathers the pull request facts, evaluates, and writes the result: the
// "Open Ship Approvals" Check, an approving review when the Policy allows it, and the dismissal of Open Ship's earlier
// approvals that no longer hold. A pull request that changes the Policy also gets a comment that lists its errors.
//
// Runs of one pull request evaluate one at a time, so the last evaluation reads the latest Forge state. Every write
// first looks for what an earlier attempt wrote, so a Run that resumes after a restart writes nothing twice.
import { defineWorkflow, type DurableRuntime, type Json, type RunContext, type StartRunResult } from "../durable/durable.ts";
import { diffFiles } from "../forge/diff.ts";
import type { ClassifierWork, StewardEvent } from "../steward/steward.ts";
import {
	canWrite,
	type Forge,
	type MergeGroupRef,
	openerOf,
	type Permission,
	type PullRequestRef,
	type RepoRef,
	shortSha,
	type SubmittedReview,
} from "../forge/forge.ts";
import {
	breaksPolicyResult,
	type CheckResult,
	classifierText,
	evaluatePolicy,
	matchedClassifiers,
	MAX_CHANGED_FILES,
	mergeQueueStampResult,
	type Person,
	type PullRequestFacts,
	TITLES,
	tooLargeResult,
	unfinishedResult,
	unusablePolicyResult,
	withheldResult,
} from "./evaluate.ts";
import { errorText, withoutSecrets } from "../shared/errors.ts";
import { type CodeReviewResult, readCodeReview, type RequestReview } from "./code-review.ts";
import {
	type AnswerValue,
	type ClassifierAnswer,
	type ClassifierName,
	type ClassifierValue,
	CODE_REVIEW,
	REPO_CLASSIFIER_PREFIX,
} from "./conditions.ts";
import { type Policy, parsePolicy, POLICY_PATHS, policyClassifiers, rawPolicyMode } from "./policy.ts";
import {
	answerOf,
	type ClassifierDefinition,
	type ClassifierRequest,
	type ClassifierResult,
	classifierOfPath,
	classifierReadErrors,
	classifierResultKey,
	classifierRunName,
	type LoadedClassifier,
	loadClassifier,
} from "./classifiers.ts";

export const APPROVALS_CHECK_NAME = "Open Ship Approvals";

const POLICY_COMMENT_MARKER = "<!-- open-ship-policy-check -->";
const APPROVAL_MARKER = "<!-- open-ship-approval -->";
const RESULTS_MARKER = "<!-- open-ship-approvals-results -->";

/**
 * What a Command or a comment change asks of an Approvals Run before it evaluates. `approve`: `@open-ship approve`
 * fills a Seat for its author on `sha` (a full or short SHA). `revoke`: the comment was edited or deleted. `rerun`:
 * `@open-ship approvals rerun [sha]` runs the Classifiers again; a full SHA from a maintainer also vouches for that
 * commit of a fork pull request.
 */
export type ApprovalsAction =
	| { readonly type: "approve"; readonly commentId: number; readonly author: string; readonly sha: string }
	| { readonly type: "revoke"; readonly commentId: number }
	| { readonly type: "rerun"; readonly sha?: string };

/** `wakeAt`: the Run sleeps until this time (epoch milliseconds) before it evaluates, as when a `max_age` runs out. */
type ApprovalsInput = { owner: string; repo: string; number: number; headSha: string; action?: ApprovalsAction & Json; wakeAt?: number };

export interface ApprovalsRequest {
	readonly repo: RepoRef;
	readonly number: number;
	readonly headSha: string;
	readonly deliveryId: string;
	readonly action?: ApprovalsAction;
	/** Evaluate at this time (epoch milliseconds), not now. */
	readonly wakeAt?: number;
}

/** A `merge_group` event: GitHub asks for the checks of a merge queue commit. */
export interface MergeGroupRequest {
	readonly repo: RepoRef;
	readonly group: MergeGroupRef;
	readonly deliveryId: string;
}

type StampInput = { owner: string; repo: string; headSha: string; headRef: string; baseRef: string };

/** A Seat filled by `@open-ship approve`, by comment ID. `at`: when Open Ship took the Command, for `max_age`. */
type CommentApprovals = Record<string, { author: string; sha: string; at?: number }>;

const FULL_SHA = /^[0-9a-f]{40}$/;

export interface ApprovalsEngineOptions {
	/** Start a Review of a head commit, for a Policy that reads `open-ship/code_review`. */
	readonly requestReview?: RequestReview;
	/** Send an event to the running Steward session of a pull request, if one runs. */
	readonly wakeSteward?: (pr: PullRequestRef, requestId: string, event: StewardEvent) => Promise<unknown>;
	/** Start an Approvals Run, as an event would: for another pull request, or for this one at a later time. */
	readonly evaluate?: (request: ApprovalsRequest) => Promise<unknown>;
	/** Start a custom Classifier run; false when none can start (for example at a Spend limit). */
	readonly startClassifier?: (request: ClassifierRequest) => Promise<boolean>;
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
			async evaluate(input, state, run) {
				if (input.wakeAt !== undefined && run.now() < input.wakeAt) return { next: "evaluate", state, sleep: { until: input.wakeAt } };
				await oneAtATime(`${input.owner}/${input.repo}#${input.number}`, async () => {
					if (input.action) await applyAction(input, run);
					await evaluate(input, run);
				});
				return { done: true };
			},
		},
		async fail(input, _state, _run, error) {
			const repo: RepoRef = { owner: input.owner, name: input.repo };
			const found = await readPolicy(forge, repo, await forge.getDefaultBranch(repo)).catch(() => undefined);
			const result = unfinishedResult(found === undefined ? "enforce" : rawPolicyMode(found.text), errorText(error));
			await writeCheck(repo, { repo, number: input.number }, input.headSha, result);
		},
	});

	// The Merge queue stamp: the Approvals Check on a merge group commit, from the Approvals Checks of its pull requests.
	const stampWorkflow = defineWorkflow<StampInput, null>({
		name: "openship.merge-queue-stamp",
		version: 1,
		start: "stamp",
		initial: () => null,
		steps: {
			async stamp(input) {
				await stampMergeGroup(input);
				return { done: true };
			},
		},
		async fail(input, _state, _run, error) {
			const repo: RepoRef = { owner: input.owner, name: input.repo };
			const found = await readPolicy(forge, repo, await forge.getDefaultBranch(repo)).catch(() => undefined);
			const result = unfinishedResult(found === undefined ? "enforce" : rawPolicyMode(found.text), errorText(error));
			await upsertCheck(repo, input.headSha, stampExternalId(repo, input.headSha), result);
		},
	});

	async function stampMergeGroup(input: StampInput): Promise<void> {
		const repo: RepoRef = { owner: input.owner, name: input.repo };
		// A Repo with no Policy gets no Approvals Check, so its merge groups get no stamp either.
		const found = await readPolicy(forge, repo, await forge.getDefaultBranch(repo));
		if (found === undefined) return;
		const group: MergeGroupRef = { headSha: input.headSha, headRef: input.headRef, baseRef: input.baseRef };
		const numbers = await forge.listMergeGroupPullRequests(repo, group);
		const pulls = await Promise.all(
			numbers.map(async (number) => {
				const ref: PullRequestRef = { repo, number };
				const { headSha } = await forge.getPullRequest(ref);
				return { number, headSha, check: await forge.findCheck(repo, headSha, approvalsExternalId(ref, headSha)) };
			}),
		);
		await upsertCheck(repo, input.headSha, stampExternalId(repo, input.headSha), mergeQueueStampResult(rawPolicyMode(found.text), pulls));
	}

	/** Record what a Command or a comment change asks. Each change can be made again after a restart. */
	async function applyAction(input: ApprovalsInput, run: RunContext): Promise<void> {
		const key = prKey(input);
		const action = input.action!;
		if (action.type === "approve" || action.type === "revoke") {
			await run.updateRecord(`${key}/comment-approvals`, (value) => {
				const approvals = { ...((value ?? {}) as CommentApprovals) };
				if (action.type === "approve") approvals[String(action.commentId)] = { author: action.author, sha: action.sha.toLowerCase(), at: run.now() };
				else delete approvals[String(action.commentId)];
				return approvals as Json;
			});
			return;
		}
		const sha = action.sha?.toLowerCase();
		if (sha !== undefined && FULL_SHA.test(sha)) {
			await run.updateRecord(`${key}/vouched`, (value) => {
				const vouched = (value ?? []) as string[];
				return vouched.includes(sha) ? vouched : [...vouched, sha];
			});
		}
		// Each rerun request adds one round for the commit: the Classifiers run again under new Run names.
		await run.updateRecord(roundKey(key, sha !== undefined && FULL_SHA.test(sha) ? sha : input.headSha), (value) => {
			const requests = (value ?? []) as string[];
			return requests.includes(run.runName) ? requests : [...requests, run.runName];
		});
	}

	async function evaluate(input: ApprovalsInput, run: RunContext): Promise<void> {
		const repo: RepoRef = { owner: input.owner, name: input.repo };
		const ref: PullRequestRef = { repo, number: input.number };
		const pr = await forge.getPullRequest(ref);
		const key = prKey(input);
		if (!pr.open) {
			await releaseWithheld(key, ref, run);
			return;
		}
		// A later push has its own Run; this commit's result no longer matters.
		if (pr.headSha !== input.headSha) return;
		const defaultBranch = await forge.getDefaultBranch(repo);
		const reviews = await forge.listSubmittedReviews(ref);
		// One approval of a commit would count for every open pull request with that head commit.
		const sharing = (await forge.listOpenPullRequestsWithHead(repo, pr.headSha)).filter((n) => n !== ref.number);
		if (sharing.length > 0) {
			if ((await readPolicy(forge, repo, defaultBranch)) === undefined) return;
			const result = withheldResult(sharing, pr.headSha);
			await writeApproval(ref, pr.headSha, false, reviews);
			await writeResults(ref, pr.headSha, result);
			await writeCheck(repo, ref, pr.headSha, result);
			await run.writeRecord(`${key}/withheld`, { sha: pr.headSha, with: sharing });
			// The other pull requests are withheld too; each one that is not yet is evaluated again.
			for (const other of sharing) {
				const check = await forge.findCheck(repo, pr.headSha, approvalsExternalId({ repo, number: other }, pr.headSha));
				if (check?.output?.title === TITLES.withheld()) continue;
				await options.evaluate?.({ repo, number: other, headSha: pr.headSha, deliveryId: `${run.runName}/withheld/${other}` });
			}
			return;
		}
		await releaseWithheld(key, ref, run);
		// A change this large is not read at all: its diff is too big to fetch and to judge.
		if (pr.changedFiles >= MAX_CHANGED_FILES) {
			const found = await readPolicy(forge, repo, defaultBranch);
			if (found === undefined) return;
			const result = tooLargeResult(rawPolicyMode(found.text), pr.changedFiles);
			await writeApproval(ref, pr.headSha, false, reviews);
			await writeResults(ref, pr.headSha, result);
			await writeCheck(repo, ref, pr.headSha, result);
			return;
		}
		const files = diffFiles(await forge.getPullRequestDiff(ref));

		const headErrors = await checkChangedPolicyFiles(ref, pr.headSha, files);

		// The rules that apply are the ones on the default branch, never the pull request's own.
		const found = await readPolicy(forge, repo, defaultBranch);
		if (found === undefined) return;
		const text = found.text;
		const parsed = parsePolicy(text);
		const loaded = parsed.ok ? await loadClassifiers(repo, parsed.policy, defaultBranch) : new Map<string, LoadedClassifier>();
		const policyErrors = parsed.ok ? classifierReadErrors(parsed.policy, loaded) : parsed.errors;

		let result: CheckResult;
		let wake = false;
		let blocking: ClassifierWork[] = [];
		if (!parsed.ok || policyErrors.length > 0) result = unusablePolicyResult(rawPolicyMode(text), found.path, policyErrors);
		else if (headErrors.length > 0) result = breaksPolicyResult(parsed.policy.mode, headErrors);
		else {
			const policy = parsed;
			// On a fork pull request, no Classifier answer counts until a maintainer vouches for the head commit.
			const fork = pr.headRepo.toLowerCase() !== `${repo.owner}/${repo.name}`.toLowerCase();
			const vouched = !fork || ((await run.readRecord(`${key}/vouched`)) as string[] | null)?.includes(pr.headSha.toLowerCase()) === true;
			const round = (((await run.readRecord(roundKey(key, pr.headSha))) as string[] | null)?.length ?? 0) + 1;
			let codeReview: Promise<CodeReviewResult> | undefined;
			/** Why a custom Classifier run ended with no result, as it stored it, for the summary. */
			const reasons = new Map<ClassifierName, string>();
			/** The custom Classifier runs started on this head commit; with `run: sequential`, one runs at a time. */
			const startedKey = `${key}/classifier-runs/${pr.headSha.toLowerCase()}`;
			const oneRuns = async () => {
				for (const name of ((await run.readRecord(startedKey)) ?? []) as string[]) {
					if ((await run.readRecord(classifierResultKey(name))) === null) return true;
				}
				return false;
			};
			const asked = new Map<ClassifierName, Promise<ClassifierValue>>();
			// Each Classifier is asked once per evaluation, however often a condition or a trial reads it.
			const classifier = (name: ClassifierName): Promise<ClassifierValue> => {
				let value = asked.get(name);
				if (!value) asked.set(name, (value = ask(name)));
				return value;
			};
			const ask = async (name: ClassifierName): Promise<ClassifierValue> => {
				if (!vouched) return "unvouched";
				if (name === CODE_REVIEW) {
					codeReview ??= readCodeReview(forge, ref, pr.headSha, requestReview);
					return (await codeReview).value;
				}
				const found = loaded.get(name);
				if (found?.kind !== "ok") return "error";
				const definition = found.definition;
				const runName = classifierRunName(ref, definition.name, pr.headSha, definition.hash, round);
				const stored = (await run.readRecord(classifierResultKey(runName))) as ClassifierResult | null;
				if (stored) {
					if (stored.status !== "answered") reasons.set(name, withoutSecrets(stored.reason.split("\n")[0]!.trim()));
					return answerOf(definition, stored);
				}
				// The next Classifier starts when the one that runs stored its result, which evaluates the Policy again.
				if (policy.policy.run === "sequential" && (await oneRuns())) return "pending";
				const started = await (options.startClassifier?.({
					pr: ref,
					headSha: pr.headSha,
					title: pr.title,
					body: pr.body,
					baseRef: pr.baseRef,
					definition,
					round,
					payer: openerOf(pr),
				}) ?? Promise.resolve(false));
				if (!started) return "error";
				await run.updateRecord(startedKey, (value) => {
					const names = (value ?? []) as string[];
					return names.includes(runName) ? names : [...names, runName];
				});
				return "pending";
			};
			if (policy.policy.run === "parallel") for (const name of matchedClassifiers(policy.policy, files)) await classifier(name);
			const gathered = await gatherFacts(
				ref,
				{ author: pr.author, authorIsBot: pr.authorIsBot, headSha: pr.headSha, baseRef: pr.baseRef, commits: pr.commits },
				files,
				reviews,
				classifier,
				((await run.readRecord(`${key}/comment-approvals`)) ?? {}) as CommentApprovals,
			);
			const facts: PullRequestFacts = { ...gathered, reason: (name) => reasons.get(name), now: run.now() };
			result = await evaluatePolicy(policy.policy, facts);
			if (policy.policy.mode === "enforce" && codeReview && result.classifiers.get(CODE_REVIEW) === "fail" && result.conclusion !== "success") {
				// The Check waits on an open Important Finding when a passing Review would change its result.
				const passing = await evaluatePolicy(policy.policy, {
					...facts,
					classifier: async (name) => (name === CODE_REVIEW ? "pass" : classifier(name)),
				});
				if (passing.title !== result.title || passing.conclusion !== result.conclusion) wake = true;
			}
			if (policy.policy.mode === "enforce" && result.conclusion !== "success") {
				blocking = await blockingClassifiers(policy.policy, facts, result, loaded, pr.headSha);
			}
		}

		await writeApproval(ref, pr.headSha, result.approve, reviews);
		await writeResults(ref, pr.headSha, result);
		await writeCheck(repo, ref, pr.headSha, result);
		// A result that `max_age` makes too old changes the Check with no event: evaluate again at that time.
		if (result.expiresAt !== undefined) {
			const wakeAt = result.expiresAt;
			await options.evaluate?.({ repo, number: ref.number, headSha: pr.headSha, deliveryId: `max-age/${key}/${pr.headSha}/${wakeAt}`, wakeAt });
		}
		if (wake) await wakeSteward(ref, pr.headSha);
		if (blocking.length > 0) {
			const requestId = `${ref.repo.owner}/${ref.repo.name}#${ref.number}/approvals-wake/${pr.headSha}/classifiers`;
			await options.wakeSteward?.(ref, requestId, { type: "look", classifiers: blocking });
		}
	}

	/**
	 * The custom Classifiers whose answer holds the Check: another answer would change the Check result. Each other
	 * answer is tried with the other Classifier results as they are, so the trial starts no Classifier run.
	 */
	async function blockingClassifiers(
		policy: Policy,
		facts: PullRequestFacts,
		result: CheckResult,
		loaded: ReadonlyMap<string, LoadedClassifier>,
		headSha: string,
	): Promise<ClassifierWork[]> {
		const blocking: ClassifierWork[] = [];
		for (const [name, value] of result.classifiers) {
			const found = loaded.get(name);
			if (!name.startsWith(REPO_CLASSIFIER_PREFIX) || typeof value !== "object" || found?.kind !== "ok") continue;
			for (const other of otherAnswers(found.definition, value)) {
				const trial = await evaluatePolicy(policy, {
					...facts,
					classifier: async (n) => (n === name ? other : (result.classifiers.get(n) ?? "pending")),
				});
				if (trial.title !== result.title || trial.conclusion !== result.conclusion) {
					blocking.push({ name, question: found.definition.description, answer: classifierText(value), headSha });
					break;
				}
			}
		}
		return blocking;
	}

	async function gatherFacts(
		ref: PullRequestRef,
		pr: { author: string; authorIsBot: boolean; headSha: string; baseRef: string; commits: number },
		files: PullRequestFacts["files"],
		reviews: readonly SubmittedReview[],
		classifier: PullRequestFacts["classifier"],
		commentApprovals: CommentApprovals,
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
				const at = review.submittedAt === undefined ? Number.NaN : Date.parse(review.submittedAt);
				approvers.push({ login: review.author, isBot: review.authorIsBot, ...(!Number.isNaN(at) && { approvedAt: at }) });
			} else if (review.state === "changes_requested") changesRequestedBy.push(review.author);
		}
		// `@open-ship approve` fills a Seat for its author on the commit it names, while the comment stands unchanged.
		for (const approval of Object.values(commentApprovals)) {
			if (!pr.headSha.toLowerCase().startsWith(approval.sha)) continue;
			if (approvers.some((a) => a.login.toLowerCase() === approval.author.toLowerCase())) continue;
			if (changesRequestedBy.some((l) => l.toLowerCase() === approval.author.toLowerCase())) continue;
			if (canWrite(await permission(approval.author))) {
				approvers.push({ login: approval.author, isBot: false, ...(approval.at !== undefined && { approvedAt: approval.at }) });
			}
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
			commits: pr.commits,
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
					: `A new commit was pushed. Open Ship approved ${shortSha(review.commitId)} only.`;
			await forge.dismissReview(ref, review.id, message);
		}
		if (approve && !active.some((r) => r.commitId === headSha)) {
			await forge.postApproval(ref, {
				commitId: headSha,
				body: `Open Ship approves ${shortSha(headSha)}: every Rule of the Policy that applies lets Open Ship approve, and every Seat is filled.\n\n${APPROVAL_MARKER}`,
			});
		}
	}

	/**
	 * Evaluate again each pull request that was withheld with this one, once this one no longer has that head commit
	 * open: it closed, or it got a new head commit.
	 */
	async function releaseWithheld(key: string, ref: PullRequestRef, run: RunContext): Promise<void> {
		const held = (await run.readRecord(`${key}/withheld`)) as { sha: string; with: number[] } | null;
		if (!held) return;
		for (const other of held.with) {
			const pull = await forge.getPullRequest({ repo: ref.repo, number: other });
			if (!pull.open || pull.headSha !== held.sha) continue;
			await options.evaluate?.({ repo: ref.repo, number: other, headSha: held.sha, deliveryId: `${run.runName}/released/${other}` });
		}
		await run.writeRecord(`${key}/withheld`, null);
	}

	async function writeCheck(repo: RepoRef, ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void> {
		await upsertCheck(repo, headSha, approvalsExternalId(ref, headSha), result);
	}

	/** Create the Approvals Check with this external ID on a commit, or update the one that an earlier write made. */
	async function upsertCheck(repo: RepoRef, headSha: string, externalId: string, result: CheckResult): Promise<void> {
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
	 * Wake the Steward session of the pull request, if one runs, to look at the open Important Findings that hold the
	 * Check. The session finds them itself and skips the ones it already worked on. It wakes once per head commit,
	 * however often the Policy is evaluated.
	 */
	async function wakeSteward(ref: PullRequestRef, headSha: string): Promise<void> {
		const requestId = `${ref.repo.owner}/${ref.repo.name}#${ref.number}/approvals-wake/${headSha}`;
		await options.wakeSteward?.(ref, requestId, { type: "look" });
	}

	/**
	 * Keep one results comment on a pull request whose Policy reads a Classifier: the Check title, each Classifier
	 * result and the Policy state. Each evaluation edits it in place. A pull request whose Policy reads no Classifier
	 * gets none, but a comment that exists is kept up to date.
	 */
	async function writeResults(ref: PullRequestRef, headSha: string, result: CheckResult): Promise<void> {
		const existing = (await forge.listComments(ref)).find((c) => c.body.includes(RESULTS_MARKER));
		if (!existing && result.classifiers.size === 0 && result.advisory.size === 0) return;
		const body = [`**Open Ship Approvals** for ${shortSha(headSha)}: ${result.title}`, "", result.summary, "", RESULTS_MARKER].join("\n");
		if (!existing) await forge.postComment(ref, body);
		else if (existing.body !== body) await forge.editComment(ref.repo, existing.id, body);
	}

	/** Read the custom Classifiers that a Policy reads, at a ref. */
	async function loadClassifiers(repo: RepoRef, policy: Policy, ref: string): Promise<Map<string, LoadedClassifier>> {
		const names = policyClassifiers(policy);
		const loaded = await Promise.all(names.map((name) => loadClassifier(forge, repo, name.slice(REPO_CLASSIFIER_PREFIX.length), ref)));
		return new Map(names.map((name, i) => [name, loaded[i]!]));
	}

	/**
	 * Validate the policy files that a pull request changes (the Policy and Classifier definitions) at its head commit,
	 * and comment on their errors. Returns the errors.
	 */
	async function checkChangedPolicyFiles(ref: PullRequestRef, headSha: string, files: PullRequestFacts["files"]): Promise<string[]> {
		const paths = files.flatMap((f) => [f.path, f.oldPath]);
		const changed: string[] = [];
		const errors: string[] = [];
		if (paths.some((p) => (POLICY_PATHS as readonly string[]).includes(p))) {
			const found = await readPolicy(forge, ref.repo, headSha);
			if (found !== undefined) {
				changed.push(found.path);
				const parsed = parsePolicy(found.text);
				if (!parsed.ok) errors.push(...parsed.errors);
				else errors.push(...classifierReadErrors(parsed.policy, await loadClassifiers(ref.repo, parsed.policy, headSha)));
			}
		}
		const names = [...new Set(paths.map(classifierOfPath).filter((n) => n !== undefined))];
		for (const name of names) {
			const loaded = await loadClassifier(forge, ref.repo, name, headSha);
			if (loaded.kind === "missing") continue;
			changed.push(`.open-ship/classifiers/${name}/`);
			if (loaded.kind === "invalid") errors.push(...loaded.errors);
		}
		if (changed.length > 0) await commentOnPolicy(ref, headSha, changed, errors);
		return errors;
	}

	/** List the errors of the policy files that a pull request changes, in one comment that later pushes edit in place. */
	async function commentOnPolicy(ref: PullRequestRef, headSha: string, changed: readonly string[], errors: readonly string[]): Promise<void> {
		const existing = (await forge.listComments(ref)).find((c) => c.body.includes(POLICY_COMMENT_MARKER));
		const short = shortSha(headSha);
		const names = changed.map((p) => `\`${p}\``).join(", ");
		const one = changed.length === 1;
		let body: string;
		if (errors.length > 0) {
			const count = errors.length === 1 ? "1 error" : `${errors.length} errors`;
			body = [
				`**Open Ship**: ${names} in this pull request ${one ? "has" : "have"} ${count} (at ${short}). The policy files on the default branch stay in force until valid ones are merged.`,
				"",
				...errors.map((e) => `- ${e}`),
				"",
				POLICY_COMMENT_MARKER,
			].join("\n");
		} else {
			if (!existing) return;
			body = `**Open Ship**: ${names} in this pull request ${one ? "is" : "are"} valid (at ${short}).\n\n${POLICY_COMMENT_MARKER}`;
		}
		if (!existing) await forge.postComment(ref, body);
		else if (existing.body !== body) await forge.editComment(ref.repo, existing.id, body);
	}

	return {
		workflows: [workflow, stampWorkflow],
		/**
		 * Evaluate the Policy again after a Review of a head commit ended, when the Policy on the default branch reads
		 * the Review. Other Repos get no Approvals Run.
		 */
		async afterReview(runtime: DurableRuntime, pr: PullRequestRef, headSha: string, runName: string): Promise<StartRunResult | undefined> {
			const found = await readPolicy(forge, pr.repo, await forge.getDefaultBranch(pr.repo));
			if (found === undefined || !found.text.includes(CODE_REVIEW)) return undefined;
			return this.start(runtime, { repo: pr.repo, number: pr.number, headSha, deliveryId: `${runName}/done` });
		},
		/** Evaluate the Policy again after a custom Classifier run stored its result. */
		afterClassifier(runtime: DurableRuntime, pr: PullRequestRef, headSha: string, runName: string): Promise<StartRunResult> {
			return this.start(runtime, { repo: pr.repo, number: pr.number, headSha, deliveryId: `${runName}/done` });
		},
		/** Post the Merge queue stamp on a merge group commit. A redelivered event starts nothing. */
		stampMergeGroup(runtime: DurableRuntime, request: MergeGroupRequest): Promise<StartRunResult> {
			const { repo, group } = request;
			return runtime.startRun(stampWorkflow, {
				name: `${stampExternalId(repo, group.headSha)}/${request.deliveryId}`,
				requestId: `${request.deliveryId}/merge-queue-stamp`,
				input: { owner: repo.owner, repo: repo.name, headSha: group.headSha, headRef: group.headRef, baseRef: group.baseRef },
			});
		},
		start(runtime: DurableRuntime, request: ApprovalsRequest): Promise<StartRunResult> {
			const { repo } = request;
			return runtime.startRun(workflow, {
				name: `${repo.owner}/${repo.name}#${request.number}/approvals/${request.headSha}/${request.deliveryId}`,
				requestId: `${request.deliveryId}/approvals`,
				input: {
					owner: repo.owner,
					repo: repo.name,
					number: request.number,
					headSha: request.headSha,
					...(request.action && { action: request.action as ApprovalsAction & Json }),
					...(request.wakeAt !== undefined && { wakeAt: request.wakeAt }),
				},
			});
		},
	};
}

/** The Policy file at a ref: `.open-ship/approvals.yml`, or `.open-ship/approvals.yaml` when the first does not exist. */
async function readPolicy(forge: Forge, repo: RepoRef, ref: string): Promise<{ path: string; text: string } | undefined> {
	for (const path of POLICY_PATHS) {
		const text = await forge.readFile(repo, path, ref);
		if (text !== undefined) return { path, text };
	}
	return undefined;
}

/** The external ID of the Approvals Check on a head commit of a pull request. */
function approvalsExternalId(ref: PullRequestRef, headSha: string): string {
	return `${ref.repo.owner}/${ref.repo.name}#${ref.number}/approvals/${headSha}`;
}

/** The external ID of the Merge queue stamp on a merge group commit. */
function stampExternalId(repo: RepoRef, headSha: string): string {
	return `${repo.owner}/${repo.name}/merge-queue/${headSha}`;
}

function prKey(input: { owner: string; repo: string; number: number }): string {
	return `${input.owner}/${input.repo}#${input.number}`;
}

/** The record that lists the rerun requests for a head commit; the round of its Classifier runs is one more. */
function roundKey(key: string, headSha: string): string {
	return `${key}/classifier-reruns/${headSha.toLowerCase()}`;
}

/** Each answer that differs from `answer` in one output: every other word, or the ends of a numeric range. */
function otherAnswers(definition: ClassifierDefinition, answer: ClassifierAnswer): ClassifierAnswer[] {
	const others: ClassifierAnswer[] = [];
	for (const [output, current] of Object.entries(answer.outputs)) {
		const def = definition.outputs[output];
		if (!def) continue;
		const values: AnswerValue[] =
			current.type === "numeric"
				? def.type === "numeric"
					? [def.min, def.max].filter((v) => v !== current.value).map((v) => ({ type: "numeric", value: v }))
					: []
				: current.values.filter((v) => v !== current.value).map((v) => ({ ...current, value: v }));
		for (const value of values) others.push({ ...answer, outputs: { ...answer.outputs, [output]: value } });
	}
	return others;
}

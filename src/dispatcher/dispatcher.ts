// The Dispatcher turns Forge events and Commands into Runs. It reads the Repo config from the base branch of each
// pull request, applies the rules for drafts, forks, bots and permissions, and posts a short tip comment when it
// does not start a Review that a person may expect. It starts Steward sessions as the Repo config's Steward mode
// says, or when a person asks (`@open-ship steward` or the `open-ship-steward` label), and sends later events and
// Commands (`@open-ship stop`, `@open-ship <instruction>`) to the session.
import { changedPaths } from "../forge/diff.ts";
import { type CheckRun, canWrite, type CommentReaction, type Forge, openerOf, type PullRequest, type PullRequestRef, type RepoRef, repoFullName } from "../forge/forge.ts";
import type { ApprovalsRequest } from "../approvals/approvals.ts";
import type { MergeGroupRequest } from "../approvals/merge-queue.ts";
import { changesPolicy, type PolicyChangeRequest } from "../approvals/policy-change.ts";
import { APPROVALS_CHECK_NAME } from "../approvals/outcome.ts";
import { resolveReplyMarker } from "../approvals/commands.ts";
import { listFindings, MAX_RESOLVE_IDS } from "../approvals/code-review.ts";
import { FINDING_ID } from "../review/findings.ts";
import type { ReviewLevel } from "../instance-config/instance-config.ts";
import type {
	CheckRerunEvent,
	CheckRunEvent,
	CheckSuiteRerunEvent,
	CommentChangeEvent,
	ForgeEvent,
	LabelEvent,
	PullRequestEvent,
	PullRequestInfo,
	PushEvent,
	ReviewCommentEvent,
	ReviewEvent,
} from "../forge/webhooks.ts";
import type { SignalRunResult } from "../durable/durable.ts";
import { type AgentSwitches, connectsRepo } from "../instance-config/instance-config.ts";
import { createAgentGate } from "./agent-gate.ts";
import type { RepoConfigCheckRequest } from "../repo-config/config-check.ts";
import {
	botLogin,
	type LoadedRepoConfig,
	loadRepoConfig,
	REPO_CONFIG_PATH,
	type RepoConfig,
	type RepoConfigOptions,
} from "../repo-config/repo-config.ts";
import { REVIEW_CHECK_NAME, type ReviewRequest, SKIPPED_SUFFIX } from "../review/review.ts";
import { type RepoSpendLimits, type SpendAccount, type SpendGuard, type SpendStop, spendMarker } from "../spend/spend.ts";
import { STEWARD_LABEL, type StewardEvent, stewardOptedOut, type StewardRequest, type StewardRequestResult } from "../steward/steward.ts";

export type CommentEvent = Extract<ForgeEvent, { kind: "issue_comment.created" }>;

/** The Spend check before a Run starts: true when a Spend limit stops it, after it said so on the pull request. */
export type SpendStopped = () => Promise<boolean>;

export interface DispatchTargets {
	/** Start a Review. The Durable runtime calls `spendStopped` only when the Instance Credential may pay for it. */
	startReview(request: ReviewRequest, spendStopped: SpendStopped): Promise<unknown>;
	/** Skip a Review that the Spend left cannot pay for: a neutral Review Check and one comment that names the limit. */
	skipReview(request: ReviewRequest, stop: SpendStop): Promise<unknown>;
	/** Validate the Repo config that a pull request changes, and comment on the errors. */
	checkRepoConfig(request: RepoConfigCheckRequest): Promise<unknown>;
	/**
	 * The `@open-ship review always` subscription of the pull request to Reviews on push; `undefined` when there is
	 * none. `payer` is the commenter, who pays for those Reviews; a subscription from before the Payer existed has no
	 * `payer`, and the opener pays.
	 */
	reviewSubscription(pr: PullRequestRef): Promise<{ readonly payer?: string } | undefined>;
	/** Subscribe the pull request to Reviews on push, paid by `payer`; `null` ends the subscription. */
	setReviewSubscription(pr: PullRequestRef, payer: string | null): Promise<void>;
	/**
	 * Start a Steward session on a pull request: a person with write access asked, or the Repo config's Steward mode.
	 * The Durable runtime calls `spendStopped` only when the Instance Credential may pay for it.
	 */
	startSteward(request: StewardRequest, spendStopped: SpendStopped): Promise<StewardRequestResult>;
	/** Send an event to the Steward session of a pull request, when one runs; `no-run` when none runs. */
	signalSteward(pr: PullRequestRef, deliveryId: string, event: StewardEvent): Promise<SignalRunResult>;
	/** A branch moved: the Steward sessions of pull requests with this base branch look for a merge conflict. */
	stewardBaseMoved?(repo: RepoRef, branch: string, deliveryId: string): Promise<unknown>;
	/** Evaluate the Policy for a pull request's head commit. */
	evaluateApprovals(request: ApprovalsRequest): Promise<unknown>;
	/** Post the Merge queue stamp on a merge group commit, from the Approvals Checks of its pull requests. */
	stampMergeGroup(request: MergeGroupRequest): Promise<unknown>;
	/** Evaluate each open pull request of a Repo again: a push to the default branch changed the Policy. */
	policyChanged?(request: PolicyChangeRequest): Promise<unknown>;
}

export interface Dispatcher {
	dispatch(event: ForgeEvent): Promise<void>;
}

/** What Open Ship did with a Command: it took it, or refused it (it answered with a refusal, or the Command does nothing). */
type CommandOutcome = "taken" | "refused";

/** A Command: the first word after the trigger phrase, in lower case, and the rest of the first line. */
export interface Command {
	readonly name: string;
	readonly args: string;
}

/** The Command in the first line of a comment, or `undefined` when the comment does not start with the trigger phrase. */
export function parseCommand(body: string, triggerPhrase: string): Command | undefined {
	const first = (body.trimStart().split(/\r?\n/, 1)[0] ?? "").trim();
	if (!first.toLowerCase().startsWith(triggerPhrase.toLowerCase())) return undefined;
	const rest = first.slice(triggerPhrase.length);
	if (rest !== "" && !/^\s/.test(rest)) return undefined;
	const [name = "", ...args] = rest.trim().split(/\s+/);
	return { name: name.toLowerCase(), args: args.join(" ") };
}

export type ReviewCommandMode = "once" | "always" | "stop";

const REVIEW_MODES: Readonly<Record<string, ReviewCommandMode>> = {
	"": "once",
	once: "once",
	always: "always",
	stop: "stop",
	off: "stop",
	pause: "stop",
};

/**
 * The Command that an alias stands for. The Steward Command words of Claude Ship work here too: `steward stop`,
 * `unwatch` and `watch stop` are `stop`, and `watch` is `steward`. Other Commands come back as they are.
 */
export function commandOfAlias(command: Command): Command {
	const stop = command.args.trim().toLowerCase() === "stop";
	if ((command.name === "steward" || command.name === "watch") && stop) return { name: "stop", args: "" };
	if (command.name === "unwatch") return { name: "stop", args: command.args };
	if (command.name === "watch") return { name: "steward", args: command.args };
	return command;
}

/** A full or short commit SHA. */
const SHA = /^[0-9a-f]{7,40}$/i;

/** Check conclusions that the Steward tries to fix. */
const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

/** The mode of `@open-ship review [once|always|stop|off|pause]`, or `undefined` for other arguments. */
export function reviewCommandMode(args: string): ReviewCommandMode | undefined {
	return REVIEW_MODES[args.trim().toLowerCase()];
}

export function createDispatcher(options: {
	readonly repos: readonly string[];
	/** The Default Repo config of the Instance config, for Repos with no Repo config file. */
	readonly repoDefaults?: RepoConfig;
	/** What the Instance config adds to the rules of every Repo config, such as `steward.sandbox`. */
	readonly repoRules?: RepoConfigOptions;
	readonly triggerPhrase: string;
	/** The Agents that are on. Default: all of them. */
	readonly agents?: AgentSwitches;
	/** Whether to post tip comments. Default: true. */
	readonly tips?: boolean;
	readonly forge: Forge;
	readonly targets: DispatchTargets;
	/** Checks the Spend limits before a Run starts. Without it, nothing is checked. */
	readonly spend?: SpendGuard;
	/** The Review level of a Review whose request names none, for the expected cost of one Review. */
	readonly reviewLevel: ReviewLevel;
	/** Where the Dispatcher writes a log line. Default: `console.error`. */
	readonly log?: (message: string) => void;
}): Dispatcher {
	const { forge, targets } = options;
	const log = options.log ?? ((message: string) => console.error(message));
	const repoConfig = (repo: RepoRef, ref: string) => loadRepoConfig(forge, repo, ref, options.repoDefaults, options.repoRules);
	// Every Agent switch check goes through this gate.
	const agents = createAgentGate(forge, options.triggerPhrase, options.agents);
	return {
		async dispatch(event) {
			if (event.kind === "unhandled") return;
			if (!connectsRepo(options.repos, repoFullName(event.repo))) return;
			if (event.kind === "merge_group.checks_requested") {
				// With Approvals off, Open Ship posts no Approvals Check, so no Merge queue stamp either.
				if (!agents.on("approvals")) return;
				await targets.stampMergeGroup({ repo: event.repo, group: event.group, deliveryId: event.deliveryId });
			} else if (event.kind === "issue_comment.created") await dispatchComment(event);
			else if ("previousBody" in event) await dispatchCommentChange(event);
			else if (event.kind === "check_run.completed") await dispatchCheckRun(event);
			else if (event.kind === "check_run.rerequested") await dispatchCheckRerun(event);
			else if (event.kind === "check_suite.rerequested") await dispatchSuiteRerun(event);
			else if (event.kind === "push") await dispatchPush(event);
			else if (event.kind === "pull_request_review_comment.created") await dispatchReviewComment(event);
			else if ("review" in event) await dispatchReview(event);
			else if ("label" in event) await dispatchLabel(event);
			else if (event.kind === "pull_request.closed") {
				const ref = { repo: event.repo, number: event.pullRequest.number };
				await targets.signalSteward(ref, event.deliveryId, { type: "stop", reason: "closed" });
				// A pull request withheld because this one had the same head commit is evaluated again.
				if (agents.on("approvals")) await targets.evaluateApprovals({ ...ref, headSha: event.pullRequest.headSha, deliveryId: event.deliveryId });
			} else await dispatchPullRequest(event);
		},
	};

	async function dispatchPullRequest(event: PullRequestEvent): Promise<void> {
		const { repo, pullRequest: pr } = event;
		const ref: PullRequestRef = { repo, number: pr.number };
		const push = event.kind === "pull_request.synchronize";
		// Approvals cover every pull request, drafts and forks included.
		if (agents.on("approvals")) await targets.evaluateApprovals({ repo, number: pr.number, headSha: pr.headSha, deliveryId: event.deliveryId });
		if (event.kind !== "pull_request.ready_for_review") {
			const diff = await forge.getPullRequestDiff(ref);
			if (changedPaths(diff).includes(REPO_CONFIG_PATH)) {
				await targets.checkRepoConfig({ repo, number: pr.number, headSha: pr.headSha, deliveryId: event.deliveryId });
			}
		}
		const config = await repoConfig(repo, pr.baseRef);
		const level = config.kind === "ok" ? config.config.review.level : undefined;
		const limits = config.kind === "ok" ? config.config.spendLimits : {};
		const signalled = push ? await targets.signalSteward(ref, event.deliveryId, { type: "push" }) : undefined;
		// A push to a pull request with no session starts one, so a pull request that was open before the Steward mode
		// became `on` gets a session too. The Steward starts it once for each pull request.
		if ((!push || signalled === "no-run") && agents.on("steward") && config.kind === "ok" && stewardStartsOn(config.config, pr)) {
			// The Repo config starts the session, so the opener pays, as for an automatic Review.
			const request = { pr: ref, deliveryId: event.deliveryId, automatic: true, payer: openerOf(pr), ...(push && { onPush: true }) };
			await startSteward(request, pr.baseRef, pr.headSha, limits);
		}

		if (!agents.on("review")) return;
		// The opener of the pull request pays for an automatic Review.
		const payer = openerOf(pr);
		// A subscription is a person's request, so it also covers drafts, forks and Repos without a Repo config. The
		// person who subscribed pays for its Reviews.
		const subscription = push ? await targets.reviewSubscription(ref) : undefined;
		if (subscription) {
			const request = { repo, pullRequest: pr, deliveryId: event.deliveryId, level, trigger: "automatic", payer: subscription.payer ?? payer } as const;
			await startReview(request, limits);
			return;
		}
		if (config.kind !== "ok") return;
		const trigger = config.config.review.trigger;
		const wanted = push ? trigger === "every-push" : trigger !== "manual";
		if (!wanted) return;
		if (pr.draft || pr.fork) {
			await postTip(ref, pr);
			return;
		}
		await startReview({ repo, pullRequest: pr, deliveryId: event.deliveryId, level, trigger: "automatic", payer }, limits);
	}

	/**
	 * A branch moved. The Steward sessions on that base branch look for a merge conflict. A push to the default branch
	 * that changes a Policy file or a Classifier definition evaluates the open pull requests again. A push whose files
	 * the delivery cannot list counts as such a change.
	 */
	async function dispatchPush(event: PushEvent): Promise<void> {
		await targets.stewardBaseMoved?.(event.repo, event.branch, event.deliveryId);
		if (!agents.on("approvals")) return;
		if (event.files !== undefined && !event.files.some(changesPolicy)) return;
		if (event.branch !== (await forge.getDefaultBranch(event.repo))) return;
		await targets.policyChanged?.({ repo: event.repo, deliveryId: event.deliveryId });
	}

	async function dispatchCheckRun(event: CheckRunEvent): Promise<void> {
		if (!FAILED_CONCLUSIONS.has(event.conclusion)) return;
		for (const number of event.pullRequests) {
			await targets.signalSteward({ repo: event.repo, number }, event.deliveryId, { type: "check-failed", name: event.name });
		}
	}

	/**
	 * The re-run button on an Open Ship Check. On the Review Check it works as `@open-ship review`, and the Review
	 * completes the same Check again; on the Approvals Check it works as `@open-ship approvals rerun`. The same rules
	 * apply as for the Commands: the person who clicked needs write access and pays for the Review. A Check of a commit
	 * that is no longer the head commit starts nothing.
	 */
	async function dispatchCheckRerun(event: CheckRerunEvent): Promise<void> {
		if (event.sender.isBot) return;
		const check: RerunCheck = { name: event.name, externalId: event.externalId, headSha: event.headSha };
		if (checkPullRequest(event.repo, check) === undefined) return;
		if (!canWrite(await forge.getPermission(event.repo, event.sender.login))) return;
		await rerunCheck(event.repo, check, event.sender.login, event.deliveryId);
	}

	/**
	 * The "Re-run all checks" button: each Open Ship Check in the suite works as its own re-run button, with the same
	 * rules. The Review Check and the Skipped Check of one commit start one Review.
	 */
	async function dispatchSuiteRerun(event: CheckSuiteRerunEvent): Promise<void> {
		if (event.sender.isBot) return;
		const checks = (await forge.listSuiteChecks(event.repo, event.suiteId)).filter(
			(c) => c.headSha === event.headSha && checkPullRequest(event.repo, rerunCheckOf(c)) !== undefined,
		);
		if (checks.length === 0) return;
		if (!canWrite(await forge.getPermission(event.repo, event.sender.login))) return;
		const started = new Set<string>();
		for (const check of checks.map(rerunCheckOf)) {
			const target = reviewCheckOf(check.externalId);
			if (started.has(target)) continue;
			started.add(target);
			// One delivery asks for several Runs: each gets its own request ID.
			await rerunCheck(event.repo, check, event.sender.login, `${event.deliveryId}/${target}`);
		}
	}

	/**
	 * Re-run one Open Ship Check for `clicker`, who has write access. A Check of a commit that is no longer the head
	 * commit, or of a closed pull request, starts nothing.
	 */
	async function rerunCheck(repo: RepoRef, check: RerunCheck, clicker: string, deliveryId: string): Promise<void> {
		const number = checkPullRequest(repo, check);
		if (number === undefined) return;
		const ref: PullRequestRef = { repo, number };
		const pr = await forge.getPullRequest(ref);
		if (!pr.open || pr.headSha !== check.headSha) return;
		if (await agents.refuses(ref, check.name === APPROVALS_CHECK_NAME ? "approvals" : "review")) return;
		if (check.name === APPROVALS_CHECK_NAME) {
			await targets.evaluateApprovals({ repo, number, headSha: pr.headSha, deliveryId, action: { type: "rerun" } });
			return;
		}
		const config = await repoConfig(repo, pr.baseRef);
		const level = config.kind === "ok" ? config.config.review.level : undefined;
		await startReview(
			{
				repo,
				pullRequest: pullRequestInfo(repo, pr),
				deliveryId,
				level,
				trigger: "command",
				// The person who clicked pays for the Review they asked for.
				payer: clicker,
				// A re-run of the Skipped Check starts the Review that was skipped, on the Review Check of the head commit,
				// which `open-ship/code_review` reads. The expected cost is checked again.
				check: reviewCheckOf(check.externalId),
			},
			config.kind === "ok" ? config.config.spendLimits : {},
		);
	}

	async function dispatchLabel(event: LabelEvent): Promise<void> {
		if (event.label !== STEWARD_LABEL || event.sender.isBot) return;
		const ref: PullRequestRef = { repo: event.repo, number: event.pullRequest.number };
		if (!canWrite(await forge.getPermission(event.repo, event.sender.login))) return;
		if (event.kind === "pull_request.unlabeled") {
			await targets.signalSteward(ref, event.deliveryId, { type: "stop", reason: "label" });
			return;
		}
		if (await agents.refuses(ref, "steward")) return;
		const { baseRef, headSha } = event.pullRequest;
		const config = await repoConfig(event.repo, baseRef);
		if (await stewardOff(ref, config, baseRef)) return;
		const limits = config.kind === "ok" ? config.config.spendLimits : undefined;
		// The person who added the label pays for the whole session.
		await startSteward({ pr: ref, deliveryId: event.deliveryId, payer: event.sender.login }, baseRef, headSha, limits);
	}

	/**
	 * A submitted or dismissed review can fill or empty a Seat, so the Policy is evaluated again. The text of a review
	 * from a bot that `steward.bots` lists also goes to the Steward session of the pull request.
	 */
	async function dispatchReview(event: ReviewEvent): Promise<void> {
		const { pullRequest: pr, review } = event;
		if (agents.on("approvals")) {
			await targets.evaluateApprovals({ repo: event.repo, number: pr.number, headSha: pr.headSha, deliveryId: event.deliveryId });
		}
		if (event.kind !== "pull_request_review.submitted" || !review.authorIsBot || review.body.trim() === "") return;
		if (!(await listedBot(event.repo, pr.baseRef, review.author))) return;
		await targets.signalSteward({ repo: event.repo, number: pr.number }, event.deliveryId, {
			type: "review-comment",
			id: review.id,
			replyTo: review.id,
			author: review.author,
			body: review.body,
			path: "",
			line: null,
			bot: true,
		});
	}

	/** Whether the Repo config on `baseRef` lists the bot `login` in `steward.bots`. */
	async function listedBot(repo: RepoRef, baseRef: string, login: string): Promise<boolean> {
		const config = await repoConfig(repo, baseRef);
		return config.kind === "ok" && config.config.steward.bots.includes(botLogin(login));
	}

	async function dispatchComment(event: CommentEvent): Promise<void> {
		if (!event.isPullRequest || event.comment.authorIsBot) return;
		const parsed = parseCommand(event.comment.body, options.triggerPhrase);
		if (parsed === undefined || parsed.name === "") return;
		const command = commandOfAlias(parsed);
		// Commands from users who cannot push are ignored, so outside text cannot start work that pushes code. They get
		// no reaction either.
		if (!canWrite(await forge.getPermission(event.repo, event.comment.author))) return;
		const outcome = await takeCommand(event, command);
		await react(event, outcome === "taken" ? "eyes" : "confused");
	}

	/**
	 * Take a Command from a person with write access. The outcome is `refused` when the Command does nothing, or when
	 * Open Ship refuses it. Open Ship refuses a Command when its Agent is off, or when a Finding ID is not known. It
	 * refuses `steward` when the Steward is off in the Repo or will not work on the pull request. It also refuses
	 * `steward` when a Spend limit stops the start.
	 */
	async function takeCommand(event: CommentEvent, command: Command): Promise<CommandOutcome> {
		const ref: PullRequestRef = { repo: event.repo, number: event.number };
		if (command.name === "approve" || command.name === "approvals") {
			if (await agents.refuses(ref, "approvals")) return "refused";
			return dispatchApprovalsCommand(event, command, ref);
		}
		if (command.name === "steward") {
			if (await agents.refuses(ref, "steward")) return "refused";
			const pr = await forge.getPullRequest(ref);
			const config = await repoConfig(event.repo, pr.baseRef);
			if (await stewardOff(ref, config, pr.baseRef)) return "refused";
			const limits = config.kind === "ok" ? config.config.spendLimits : undefined;
			// The commenter pays for the whole session.
			const result = await startSteward({ pr: ref, deliveryId: event.deliveryId, payer: event.comment.author }, pr.baseRef, pr.headSha, limits);
			// The Steward refuses a fork, a bot's pull request, a closed pull request and an author without write access.
			// A refusal starts no session, and a Spend limit can also stop the start. A redelivered webhook is a duplicate
			// request, and it still gets eyes.
			return result === "refused" || result === "spend-stopped" ? "refused" : "taken";
		}
		if (command.name === "stop") {
			// With the Steward off, `stop` gets the one comment, and still ends a session that started before.
			await agents.refuses(ref, "steward");
			const signalled = await targets.signalSteward(ref, event.deliveryId, { type: "stop", reason: "command" });
			return signalled === "no-run" ? "refused" : "taken";
		}
		if (command.name !== "review") {
			if (await agents.refuses(ref, "steward")) return "refused";
			// Any other Command steers the Steward session, when one runs. The whole comment is the instruction.
			const text = event.comment.body.trimStart().slice(options.triggerPhrase.length).trim();
			const signalled = await targets.signalSteward(ref, event.deliveryId, { type: "instruction", text, author: event.comment.author });
			return signalled === "no-run" ? "refused" : "taken";
		}

		const mode = reviewCommandMode(command.args);
		if (mode === undefined) return "refused";
		if (await agents.refuses(ref, "review")) return "refused";
		const pr = await forge.getPullRequest(ref);
		if (!pr.open) return "refused";
		if (mode === "stop") {
			await targets.setReviewSubscription(ref, null);
			return "taken";
		}
		if (mode === "always") await targets.setReviewSubscription(ref, event.comment.author);
		const config = await repoConfig(event.repo, pr.baseRef);
		const level = config.kind === "ok" ? config.config.review.level : undefined;
		await startReview(
			{
				repo: event.repo,
				pullRequest: pullRequestInfo(event.repo, pr),
				deliveryId: event.deliveryId,
				level,
				trigger: "command",
				// The commenter pays for the Review they asked for.
				payer: event.comment.author,
			},
			config.kind === "ok" ? config.config.spendLimits : {},
		);
		return "taken";
	}

	/** Put a reaction on the comment of a Command. A reaction that the Forge refuses writes a log line and changes nothing else. */
	async function react(event: CommentEvent, reaction: CommentReaction): Promise<void> {
		try {
			await forge.addReaction(event.repo, event.comment.id, reaction);
		} catch (error) {
			const where = `comment ${event.comment.id} on ${repoFullName(event.repo)}#${event.number}`;
			log(`Could not add the ${reaction} reaction to ${where}: ${(error as Error).message}`);
		}
	}

	/**
	 * `@open-ship approve [sha]` fills a Seat for the commenter on the head commit, or on the named commit.
	 * `@open-ship approvals rerun [sha]` runs the Classifiers again; a full SHA also vouches for that commit of a fork
	 * pull request. Both evaluate the Policy again.
	 */
	async function dispatchApprovalsCommand(event: CommentEvent, command: Command, ref: PullRequestRef): Promise<CommandOutcome> {
		const pr = await forge.getPullRequest(ref);
		if (!pr.open) return "refused";
		const [first, second, ...rest] = command.args.trim().split(/\s+/).filter((w) => w !== "");
		const request = { repo: event.repo, number: event.number, headSha: pr.headSha, deliveryId: event.deliveryId };
		if (command.name === "approvals" && first?.toLowerCase() === "resolve") {
			const words = command.args.trim().split(/[\s,]+/).slice(1).filter((w) => w !== "");
			return resolveFindings(event, ref, pr.headSha, words, request);
		}
		if (command.name === "approve") {
			if (second !== undefined || (first !== undefined && !SHA.test(first))) return "refused";
			const sha = (first ?? pr.headSha).toLowerCase();
			await targets.evaluateApprovals({ ...request, action: { type: "approve", commentId: event.comment.id, author: event.comment.author, sha } });
			return "taken";
		}
		if (first?.toLowerCase() !== "rerun" || rest.length > 0 || (second !== undefined && !SHA.test(second))) return "refused";
		await targets.evaluateApprovals({ ...request, action: { type: "rerun", ...(second !== undefined && { sha: second.toLowerCase() }) } });
		return "taken";
	}

	/**
	 * `@open-ship approvals resolve <id> [<id>...]`: 1 to 8 Finding IDs of this pull request. A Command that names too
	 * many IDs, or an ID that is no Finding here, resolves nothing and gets one reply that says why. In a Repo with no
	 * Policy, the Approvals Run resolves the threads and replies once that no Approvals result changes.
	 */
	async function resolveFindings(
		event: CommentEvent,
		ref: PullRequestRef,
		headSha: string,
		words: readonly string[],
		request: ApprovalsRequest,
	): Promise<CommandOutcome> {
		const ids = [...new Set(words.map((w) => w.toLowerCase()))];
		let why: string | undefined;
		if (words.length === 0 || words.length > MAX_RESOLVE_IDS) {
			why = `\`resolve\` takes 1 to ${MAX_RESOLVE_IDS} Finding IDs, and this Command has ${words.length}.`;
		} else {
			const malformed = words.find((w) => !FINDING_ID.test(w.toLowerCase()));
			if (malformed !== undefined) {
				why = `\`${malformed}\` is not a Finding ID. A Finding ID is \`f-\` and 8 hex characters, as each Finding shows.`;
			} else {
				const known = new Set((await listFindings(forge, ref, headSha)).map((f) => f.id));
				const unknown = ids.filter((id) => !known.has(id));
				if (unknown.length > 0) {
					const list = unknown.map((id) => `\`${id}\``).join(", ");
					why = `${list} ${unknown.length === 1 ? "is" : "are"} no Finding of this pull request.`;
				}
			}
		}
		if (why === undefined) {
			// In a Repo with no Policy, the Approvals Run replies: its one read of the Policy decides.
			await targets.evaluateApprovals({ ...request, action: { type: "resolve", ids, author: event.comment.author, commentId: event.comment.id } });
			return "taken";
		}
		const marker = resolveReplyMarker(event.comment.id);
		if (!(await forge.listComments(ref)).some((c) => c.body.includes(marker))) {
			await forge.postComment(ref, `**Open Ship** did not resolve any Finding: ${why}\n\n${marker}`);
		}
		return "refused";
	}

	/** Editing or deleting an `@open-ship approve` comment takes the approval back. */
	async function dispatchCommentChange(event: CommentChangeEvent): Promise<void> {
		if (!agents.on("approvals")) return;
		if (!event.isPullRequest || event.comment.authorIsBot) return;
		if (parseCommand(event.previousBody, options.triggerPhrase)?.name !== "approve") return;
		const pr = await forge.getPullRequest({ repo: event.repo, number: event.number });
		if (!pr.open) return;
		await targets.evaluateApprovals({
			repo: event.repo,
			number: event.number,
			headSha: pr.headSha,
			deliveryId: event.deliveryId,
			action: { type: "revoke", commentId: event.comment.id },
		});
	}

	/**
	 * A person's review comment goes to the Steward session of the pull request, when one runs. Comments from users
	 * without write access are ignored, so outside text cannot steer a session that pushes code. Comments from bots are
	 * ignored too (Open Ship's own Review wakes the session in the Instance), except from the bots that `steward.bots`
	 * lists in the Repo config on the base branch.
	 */
	async function dispatchReviewComment(event: ReviewCommentEvent): Promise<void> {
		const { comment } = event;
		if (comment.body.trim() === "") return;
		const ref: PullRequestRef = { repo: event.repo, number: event.number };
		if (comment.authorIsBot) {
			if (!(await listedBot(event.repo, (await forge.getPullRequest(ref)).baseRef, comment.author))) return;
		} else if (!canWrite(await forge.getPermission(event.repo, comment.author))) return;
		else if (comment.inReplyTo !== undefined) {
			// The Steward never replies in a thread that a listed bot started: a person's reply there is an instruction.
			const thread = (await forge.listReviewThreads(ref)).find((t) => t.comments.some((c) => c.id === comment.inReplyTo));
			const first = thread?.comments[0];
			if (first && (await listedBot(event.repo, (await forge.getPullRequest(ref)).baseRef, first.author))) {
				const where = comment.line === null ? comment.path : `${comment.path} line ${comment.line}`;
				const text = `(A reply in the review thread that @${first.author} started on ${where}.)\n${comment.body}`;
				await targets.signalSteward(ref, event.deliveryId, { type: "instruction", text, author: comment.author, inBotThread: true });
				return;
			}
		}
		await targets.signalSteward(ref, event.deliveryId, {
			type: "review-comment",
			id: comment.id,
			replyTo: comment.inReplyTo ?? comment.id,
			author: comment.author,
			body: comment.body,
			path: comment.path,
			line: comment.line,
			...(comment.authorIsBot && { bot: true }),
		});
	}

	/** Start a Review unless a Spend limit is reached, or the Spend left under a limit cannot pay for one Review. */
	async function startReview(request: ReviewRequest, limits: RepoSpendLimits): Promise<void> {
		const { repo, pullRequest: pr } = request;
		const account: SpendAccount = { agent: "review", repo: repoFullName(repo), pullRequest: pr.number, baseRef: pr.baseRef };
		const reviewLevel = request.level ?? options.reviewLevel;
		await targets.startReview(request, async () => {
			const stop = await options.spend?.check(account, limits, { reviewLevel });
			if (!stop?.skip) return announceStop(account, stop, pr.headSha, "a Review");
			await targets.skipReview(request, stop);
			return true;
		});
	}

	/** Start a Steward session unless a Spend limit is reached. A session that runs looks at the pull request again. */
	async function startSteward(
		request: StewardRequest,
		baseRef: string,
		headSha: string,
		limits: RepoSpendLimits | undefined,
	): Promise<StewardRequestResult> {
		const { pr } = request;
		const account: SpendAccount = { agent: "steward", repo: repoFullName(pr.repo), pullRequest: pr.number, baseRef };
		return targets.startSteward(request, () => spendStopped(account, limits, headSha, "the Steward"));
	}

	/**
	 * When a Spend limit stops the account, say so once per head commit and Agent on the pull request, and return true.
	 */
	async function spendStopped(
		account: SpendAccount,
		limits: RepoSpendLimits | undefined,
		headSha: string,
		what: string,
	): Promise<boolean> {
		return announceStop(account, await options.spend?.check(account, limits), headSha, what);
	}

	/** When there is a Spend stop, say so once per head commit and Agent on the pull request, and return true. */
	async function announceStop(account: SpendAccount, stop: SpendStop | undefined, headSha: string, what: string): Promise<boolean> {
		if (!stop || account.pullRequest === undefined) return false;
		const ref: PullRequestRef = { repo: repoRef(account.repo), number: account.pullRequest };
		const marker = spendMarker(account.agent, headSha);
		if ((await forge.listComments(ref)).some((c) => c.body.includes(marker))) return true;
		await forge.postComment(ref, `**Open Ship** did not start ${what}: ${stop.message}\n\n${marker}`);
		return true;
	}

	/**
	 * Whether the Repo config turns the Steward off, so a person's request starts nothing; then say so once per pull
	 * request. A Repo with no valid Repo config still gets sessions that a person asks for.
	 */
	async function stewardOff(ref: PullRequestRef, config: LoadedRepoConfig, baseRef: string): Promise<boolean> {
		if (config.kind !== "ok" || config.config.steward.mode !== "off") return false;
		const marker = "<!-- open-ship-tip: steward-off -->";
		if (!(await forge.listComments(ref)).some((c) => c.body.includes(marker))) {
			const text = config.fromDefaults
				? `The Open Ship Steward is off in this repository: it has no \`${REPO_CONFIG_PATH}\` on \`${baseRef}\`, and \`steward.mode\` is \`off\` in the Default Repo config of this Open Ship. A maintainer can add the file with \`steward.mode: manual\` to allow sessions on request.`
				: `The Open Ship Steward is off in this repository: \`steward.mode\` is \`off\` in \`${REPO_CONFIG_PATH}\` on \`${baseRef}\`. A maintainer can set it to \`manual\` to allow sessions on request.`;
			await forge.postComment(ref, `${text}\n\n${marker}`);
		}
		return true;
	}

	/** Say once per pull request and reason why no automatic Review started, unless the Instance config turns tips off. */
	async function postTip(ref: PullRequestRef, pr: PullRequestInfo): Promise<void> {
		if (options.tips === false) return;
		const reason = pr.fork ? "fork" : "draft";
		const marker = `<!-- open-ship-tip: review-${reason} -->`;
		const comments = await forge.listComments(ref);
		if (comments.some((c) => c.body.includes(marker))) return;
		const phrase = options.triggerPhrase;
		const text =
			reason === "fork"
				? `Open Ship does not review pull requests from forks automatically. A maintainer with write access can comment \`${phrase} review\` to request a Review.`
				: `Open Ship does not review draft pull requests automatically. It reviews this pull request when it is marked ready for review, or when you comment \`${phrase} review\`.`;
		await forge.postComment(ref, `${text}\n\n${marker}`);
	}
}

/** What a re-run reads of an Open Ship Check. */
type RerunCheck = { readonly name: string; readonly externalId: string; readonly headSha: string };

function rerunCheckOf(check: CheckRun): RerunCheck {
	return { name: check.name, externalId: check.externalId ?? "", headSha: check.headSha };
}

/** The external ID of the Review Check that a re-run completes: the Skipped Check's Review is on the Review Check. */
function reviewCheckOf(externalId: string): string {
	return externalId.endsWith(SKIPPED_SUFFIX) ? externalId.slice(0, -SKIPPED_SUFFIX.length) : externalId;
}

/**
 * The pull request of an Open Ship Review or Approvals Check: the number in its external ID (`owner/repo#n/review/<sha>`
 * or `owner/repo#n/approvals/<sha>`), which a Check of a fork pull request also has. `undefined` for another Check, or
 * a Check of another Repo.
 */
function checkPullRequest(repo: RepoRef, check: RerunCheck): number | undefined {
	if (check.name !== REVIEW_CHECK_NAME && check.name !== APPROVALS_CHECK_NAME) return undefined;
	const match = /^([^#]+)#(\d+)\/(?:review|approvals)\//.exec(check.externalId);
	if (match?.[1]?.toLowerCase() !== repoFullName(repo).toLowerCase()) return undefined;
	return Number(match[2]);
}

function repoRef(fullName: string): RepoRef {
	const [owner = "", name = ""] = fullName.split("/");
	return { owner, name };
}

/**
 * Whether the Steward mode starts a session on this pull request event by itself: `on` for pull requests that are
 * ready for review, `on-drafts` for drafts too. A push starts one only on a pull request with no session. The author filters apply, and the opt-out marker in the description
 * stops the start. Forks, bots and authors without write access are refused later, without a comment.
 */
function stewardStartsOn(config: RepoConfig, pr: PullRequestInfo): boolean {
	const { mode, authors } = config.steward;
	if (mode !== "on" && mode !== "on-drafts") return false;
	if (stewardOptedOut(pr.body)) return false;
	if (pr.draft && mode !== "on-drafts") return false;
	const author = pr.author.toLowerCase();
	if (authors.include.length > 0 && !authors.include.includes(author)) return false;
	return !authors.exclude.includes(author);
}

function pullRequestInfo(repo: RepoRef, pr: PullRequest): PullRequestInfo {
	return {
		number: pr.number,
		title: pr.title,
		body: pr.body,
		draft: pr.draft,
		fork: pr.headRepo.toLowerCase() !== repoFullName(repo).toLowerCase(),
		author: pr.author,
		authorIsBot: pr.authorIsBot,
		headRef: pr.headRef,
		headSha: pr.headSha,
		baseRef: pr.baseRef,
		baseSha: pr.baseSha,
	};
}

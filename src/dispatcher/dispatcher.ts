// The Dispatcher turns Forge events and Commands into Runs. It reads the Repo config from the base branch of each
// pull request, applies the rules for drafts, forks, bots and permissions, and posts a short tip comment when it
// does not start a Review that a person may expect. `@open-ship steward` asks for a Steward session.
import { changedPaths } from "../forge/diff.ts";
import { canWrite, type Forge, type PullRequest, type PullRequestRef, type RepoRef, repoFullName } from "../forge/forge.ts";
import type { ApprovalsRequest } from "../approvals/approvals.ts";
import type { ForgeEvent, PullRequestEvent, PullRequestInfo, ReviewEvent } from "../forge/webhooks.ts";
import type { RepoConfigCheckRequest } from "../repo-config/config-check.ts";
import { loadRepoConfig, REPO_CONFIG_PATH } from "../repo-config/repo-config.ts";
import type { ReviewRequest } from "../review/review.ts";
import type { RepoSpendLimits, SpendAccount, SpendGuard } from "../spend/spend.ts";

export type CommentEvent = Extract<ForgeEvent, { kind: "issue_comment.created" }>;

export interface DispatchTargets {
	startReview(request: ReviewRequest): Promise<unknown>;
	/** Validate the Repo config that a pull request changes, and comment on the errors. */
	checkRepoConfig(request: RepoConfigCheckRequest): Promise<unknown>;
	/** Whether `@open-ship review always` subscribed the pull request to Reviews on push. */
	reviewSubscribed(pr: PullRequestRef): Promise<boolean>;
	setReviewSubscription(pr: PullRequestRef, subscribed: boolean): Promise<void>;
	/** Evaluate the Policy for a pull request's head commit. */
	evaluateApprovals(request: ApprovalsRequest): Promise<unknown>;
	/** A person with write access asked for a Steward session on a pull request. */
	startSteward(event: CommentEvent): Promise<unknown>;
}

export interface Dispatcher {
	dispatch(event: ForgeEvent): Promise<void>;
}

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

/** The mode of `@open-ship review [once|always|stop|off|pause]`, or `undefined` for other arguments. */
export function reviewCommandMode(args: string): ReviewCommandMode | undefined {
	return REVIEW_MODES[args.trim().toLowerCase()];
}

export function createDispatcher(options: {
	readonly repos: readonly string[];
	readonly triggerPhrase: string;
	readonly forge: Forge;
	readonly targets: DispatchTargets;
	/** Checks the Spend limits before a Run starts. Without it, nothing is checked. */
	readonly spend?: SpendGuard;
}): Dispatcher {
	const { forge, targets } = options;
	const connected = new Set(options.repos.map((r) => r.toLowerCase()));
	return {
		async dispatch(event) {
			if (event.kind === "unhandled") return;
			if (!connected.has(repoFullName(event.repo).toLowerCase())) return;
			if (event.kind === "issue_comment.created") await dispatchComment(event);
			else if ("review" in event) await dispatchReview(event);
			else await dispatchPullRequest(event);
		},
	};

	async function dispatchPullRequest(event: PullRequestEvent): Promise<void> {
		const { repo, pullRequest: pr } = event;
		const ref: PullRequestRef = { repo, number: pr.number };
		const push = event.kind === "pull_request.synchronize";
		// Approvals cover every pull request, drafts and forks included.
		await targets.evaluateApprovals({ repo, number: pr.number, headSha: pr.headSha, deliveryId: event.deliveryId });
		if (event.kind !== "pull_request.ready_for_review") {
			const diff = await forge.getPullRequestDiff(ref);
			if (changedPaths(diff).includes(REPO_CONFIG_PATH)) {
				await targets.checkRepoConfig({ repo, number: pr.number, headSha: pr.headSha, deliveryId: event.deliveryId });
			}
		}
		const config = await loadRepoConfig(forge, repo, pr.baseRef);
		const level = config.kind === "ok" ? config.config.review.level : undefined;
		const limits = config.kind === "ok" ? config.config.spendLimits : {};

		// A subscription is a person's request, so it also covers drafts, forks and Repos without a Repo config.
		if (push && (await targets.reviewSubscribed(ref))) {
			await startReview({ repo, pullRequest: pr, deliveryId: event.deliveryId, level, trigger: "automatic" }, limits);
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
		await startReview({ repo, pullRequest: pr, deliveryId: event.deliveryId, level, trigger: "automatic" }, limits);
	}

	/** A submitted or dismissed review can fill or empty a Seat, so the Policy is evaluated again. */
	async function dispatchReview(event: ReviewEvent): Promise<void> {
		const pr = event.pullRequest;
		await targets.evaluateApprovals({ repo: event.repo, number: pr.number, headSha: pr.headSha, deliveryId: event.deliveryId });
	}

	async function dispatchComment(event: CommentEvent): Promise<void> {
		if (!event.isPullRequest || event.comment.authorIsBot) return;
		const command = parseCommand(event.comment.body, options.triggerPhrase);
		if (command?.name !== "steward" && command?.name !== "review") return;
		const mode = command.name === "review" ? reviewCommandMode(command.args) : undefined;
		if (command.name === "review" && mode === undefined) return;
		// Commands from users who cannot push are ignored, so outside text cannot start work that pushes code.
		if (!canWrite(await forge.getPermission(event.repo, event.comment.author))) return;
		const ref: PullRequestRef = { repo: event.repo, number: event.number };
		const pr = await forge.getPullRequest(ref);
		if (command.name === "steward") {
			const account: SpendAccount = {
				agent: "steward",
				repo: repoFullName(event.repo),
				pullRequest: event.number,
				baseRef: pr.baseRef,
			};
			if (await spendStopped(account, undefined, pr.headSha, "the Steward")) return;
			await targets.startSteward(event);
			return;
		}

		if (!pr.open) return;
		if (mode === "stop") {
			await targets.setReviewSubscription(ref, false);
			return;
		}
		if (mode === "always") await targets.setReviewSubscription(ref, true);
		const config = await loadRepoConfig(forge, event.repo, pr.baseRef);
		const level = config.kind === "ok" ? config.config.review.level : undefined;
		await startReview(
			{
				repo: event.repo,
				pullRequest: pullRequestInfo(event.repo, pr),
				deliveryId: event.deliveryId,
				level,
				trigger: "command",
			},
			config.kind === "ok" ? config.config.spendLimits : {},
		);
	}

	/** Start a Review unless a Spend limit is reached. */
	async function startReview(request: ReviewRequest, limits: RepoSpendLimits): Promise<void> {
		const { repo, pullRequest: pr } = request;
		const account: SpendAccount = { agent: "review", repo: repoFullName(repo), pullRequest: pr.number, baseRef: pr.baseRef };
		if (await spendStopped(account, limits, pr.headSha, "a Review")) return;
		await targets.startReview(request);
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
		const stop = await options.spend?.check(account, limits);
		if (!stop || account.pullRequest === undefined) return false;
		const ref: PullRequestRef = { repo: repoRef(account.repo), number: account.pullRequest };
		const marker = `<!-- open-ship-spend: ${account.agent} ${headSha} -->`;
		if ((await forge.listComments(ref)).some((c) => c.body.includes(marker))) return true;
		await forge.postComment(ref, `**Open Ship** did not start ${what}: ${stop.message}\n\n${marker}`);
		return true;
	}

	/** Say once per pull request and reason why no automatic Review started. */
	async function postTip(ref: PullRequestRef, pr: PullRequestInfo): Promise<void> {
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

function repoRef(fullName: string): RepoRef {
	const [owner = "", name = ""] = fullName.split("/");
	return { owner, name };
}

function pullRequestInfo(repo: RepoRef, pr: PullRequest): PullRequestInfo {
	return {
		number: pr.number,
		title: pr.title,
		body: pr.body,
		draft: pr.draft,
		fork: pr.headRepo.toLowerCase() !== repoFullName(repo).toLowerCase(),
		author: pr.author,
		headRef: pr.headRef,
		headSha: pr.headSha,
		baseRef: pr.baseRef,
		baseSha: pr.baseSha,
	};
}

// The Dispatcher turns Forge events and Commands into Runs. It reads the Repo config from the base branch of each
// pull request, applies the rules for drafts, forks, bots and permissions, and posts a short tip comment when it
// does not start a Review that a person may expect.
import { parseCommand } from "../commands/commands.ts";
import { changedPaths } from "../forge/diff.ts";
import { canWrite, type Forge, type PullRequestRef, repoFullName } from "../forge/forge.ts";
import type { CommentEvent, ForgeEvent, PullRequestEvent, PullRequestInfo } from "../forge/webhooks.ts";
import type { RepoConfigCheckRequest } from "../repo-config/config-check.ts";
import { DEFAULT_REVIEW_LEVEL, loadRepoConfig, REPO_CONFIG_PATH } from "../repo-config/repo-config.ts";
import type { ReviewRequest } from "../review/review.ts";

export interface DispatchTargets {
	startReview(request: ReviewRequest): Promise<unknown>;
	/** Validate the Repo config that a pull request changes, and comment on the errors. */
	checkRepoConfig(request: RepoConfigCheckRequest): Promise<unknown>;
	/** Whether `@open-ship review always` subscribed the pull request to Reviews on push. */
	reviewSubscribed(pr: PullRequestRef): Promise<boolean>;
	setReviewSubscription(pr: PullRequestRef, subscribed: boolean): Promise<void>;
}

export interface Dispatcher {
	dispatch(event: ForgeEvent): Promise<void>;
}

export interface DispatcherOptions {
	readonly repos: readonly string[];
	readonly triggerPhrase: string;
	readonly forge: Forge;
	readonly targets: DispatchTargets;
}

export function createDispatcher(options: DispatcherOptions): Dispatcher {
	const { forge, targets } = options;
	const connected = new Set(options.repos.map((r) => r.toLowerCase()));

	async function onPullRequest(event: PullRequestEvent): Promise<void> {
		const { repo, pullRequest: pr } = event;
		const ref: PullRequestRef = { repo, number: pr.number };
		const push = event.kind === "pull_request.synchronize";
		if (event.kind !== "pull_request.ready_for_review") {
			const diff = await forge.getPullRequestDiff(ref);
			if (changedPaths(diff).includes(REPO_CONFIG_PATH)) {
				await targets.checkRepoConfig({ repo, number: pr.number, headSha: pr.headSha, deliveryId: event.deliveryId });
			}
		}
		const config = await loadRepoConfig(forge, repo, pr.baseRef);
		const level = config.kind === "ok" ? config.config.review.level : DEFAULT_REVIEW_LEVEL;

		// A subscription is a person's request, so it also covers drafts, forks and Repos without a Repo config.
		if (push && (await targets.reviewSubscribed(ref))) {
			await targets.startReview({ repo, pullRequest: pr, deliveryId: event.deliveryId, level, trigger: "automatic" });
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
		await targets.startReview({ repo, pullRequest: pr, deliveryId: event.deliveryId, level, trigger: "automatic" });
	}

	async function onComment(event: CommentEvent): Promise<void> {
		const { repo, comment } = event;
		if (comment.authorIsBot) return;
		const command = parseCommand(comment.body, options.triggerPhrase);
		if (command?.kind !== "review") return;
		if (!canWrite(await forge.getPermission(repo, comment.author))) return;
		const ref: PullRequestRef = { repo, number: event.pullNumber };
		const pr = await forge.getPullRequest(ref);
		if (!pr.open) return;
		if (command.mode === "stop") {
			await targets.setReviewSubscription(ref, false);
			return;
		}
		if (command.mode === "always") await targets.setReviewSubscription(ref, true);
		const config = await loadRepoConfig(forge, repo, pr.baseRef);
		const level = config.kind === "ok" ? config.config.review.level : DEFAULT_REVIEW_LEVEL;
		await targets.startReview({ repo, pullRequest: pr, deliveryId: event.deliveryId, level, trigger: "command" });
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

	return {
		async dispatch(event) {
			if (event.kind === "unhandled") return;
			if (!connected.has(repoFullName(event.repo).toLowerCase())) return;
			if (event.kind === "issue_comment.created") await onComment(event);
			else await onPullRequest(event);
		},
	};
}

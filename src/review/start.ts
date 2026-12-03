// The Review start: the one place that decides whether a Review starts. A caller gives the pull request and the cause
// of the Review: a pull request event, a Policy that reads `open-ship/code_review`, a `review` Command or a re-run of
// the Review Check. The module applies the Review Agent switch, loads the Repo config from the base branch, reads the
// Review subscription on a push and for a Policy, and applies the Automatic Review rules. It picks the Payer and the
// Review level, checks the Spend with the expected cost of one Review, skips a Review that the Spend left cannot pay
// for, posts the Spend notice at a limit and posts the draft and fork tips.
import type { DurableRuntime, StartRunResult } from "../durable/durable.ts";
import { type Forge, openerOf, type PullRequestRef, repoFullName } from "../forge/forge.ts";
import { type PullRequestEvent, type PullRequestInfo, pullRequestInfo } from "../forge/webhooks.ts";
import { REVIEW_LEVELS, type ReviewLevel } from "../instance-config/instance-config.ts";
import type { LoadedRepoConfig, RepoConfigLoader } from "../repo-config/repo-config.ts";
import { postSpendNotice, type RepoSpendLimits, type SpendAccount, type SpendGuard } from "../spend/spend.ts";
import { reviewRunName } from "./result.ts";
import type { ReviewEngine, ReviewRequest } from "./review.ts";

/**
 * Why a Review is asked for.
 * - `event`: a pull request event (opened, reopened, ready for review, or a push). The event gives the pull request as
 *   the webhook reports it. The Repo config or a Review subscription decides.
 * - `policy`: a Policy that reads `open-ship/code_review` needs a Review of the head commit `headSha`. The Repo config
 *   or a Review subscription decides, as for an event that is not a push. `asked`: the Review level that the Policy
 *   asks for, and the level of the Review that ran too low (`unknown` when it recorded none). A Review at an asked
 *   level replaces that Review on the same Check.
 * - `command`: `@open-ship review` from a person with write access, who pays.
 * - `rerun`: the re-run button of the Review Check or the Skipped Check. The person who clicked pays. `check` is the
 *   external ID of the Review Check that the Review completes.
 * A Command and a re-run give the pull request as the caller read it, and the request ID of the delivery.
 */
export type ReviewCause =
	| { readonly kind: "event"; readonly event: PullRequestEvent }
	| { readonly kind: "policy"; readonly headSha: string; readonly asked?: AskedLevel }
	| { readonly kind: "command"; readonly commenter: string; readonly pullRequest: PullRequestInfo; readonly deliveryId: string }
	| {
			readonly kind: "rerun";
			readonly clicker: string;
			readonly check: string;
			readonly pullRequest: PullRequestInfo;
			readonly deliveryId: string;
	  };

/** The Review level that a Policy asks for, and the level of the Review that ran too low, if one ran. */
export interface AskedLevel {
	readonly level: ReviewLevel;
	readonly replaces?: ReviewLevel | "unknown";
}

/**
 * What the Review start did. `started`: a Review started. `refused`: the rules start no Review. `spend-stopped`: a
 * Spend limit stopped it, or the Spend left cannot pay for it. `duplicate`: the request, or a Review of the head commit,
 * came before.
 */
export type ReviewStartResult = "started" | "refused" | "spend-stopped" | "duplicate";

export interface ReviewStart {
	/** Start a Review of the pull request `pr` for `cause`, if the rules allow it. */
	start(pr: PullRequestRef, cause: ReviewCause): Promise<ReviewStartResult>;
}

export function createReviewStart(options: {
	readonly forge: Forge;
	/** Reads the Repo config of a Repo at a ref, or the Default Repo config. */
	readonly repoConfigOf: RepoConfigLoader;
	readonly review: Pick<ReviewEngine, "start" | "skip">;
	/** The Durable runtime. It can open after the module is created. */
	readonly runtime: () => Promise<DurableRuntime>;
	/** Checks the Spend limits before a Review starts. Without it, nothing is checked. */
	readonly spend?: SpendGuard;
	/**
	 * The `@open-ship review always` subscription of the pull request; `undefined` when there is none. A subscription
	 * from before the Payer existed has no `payer`.
	 */
	readonly reviewSubscription: (pr: PullRequestRef) => Promise<{ readonly payer?: string } | undefined>;
	/** Whether the Review Agent is on. With Review off, no cause starts a Review, and the module posts nothing. */
	readonly on: boolean;
	/** Whether to post tip comments. Default: true. */
	readonly tips?: boolean;
	readonly triggerPhrase: string;
	/** The Review level of the Instance config, for a Repo config that names none. */
	readonly reviewLevel: ReviewLevel;
}): ReviewStart {
	const { forge } = options;
	return {
		async start(pr, cause) {
			if (!options.on) return "refused";
			const delivery = await deliveryOf(pr, cause);
			if (delivery === undefined) return "refused";
			const config = await options.repoConfigOf(pr.repo, delivery.pullRequest.baseRef);
			const request = await requestOf(pr, cause, delivery, config);
			if (request === undefined) return "refused";
			return startReview(request, config.kind === "ok" ? config.config.spendLimits : {});
		},
	};

	/** The Review request for `cause`, with its Payer and Review level; `undefined` when the rules start no Review. */
	async function requestOf(
		pr: PullRequestRef,
		cause: ReviewCause,
		delivery: Delivery,
		config: LoadedRepoConfig,
	): Promise<ReviewRequest | undefined> {
		const { pullRequest: info, deliveryId } = delivery;
		const base = { repo: pr.repo, pullRequest: info, deliveryId, level: config.kind === "ok" ? config.config.review.level : undefined };
		// A person who asks pays for the Review they asked for.
		if (cause.kind === "command") return { ...base, trigger: "command", payer: cause.commenter };
		// A re-run of the Skipped Check starts the Review that was skipped, on the Review Check of the head commit, which
		// `open-ship/code_review` reads. The expected cost is checked again.
		if (cause.kind === "rerun") return { ...base, trigger: "command", payer: cause.clicker, check: cause.check };
		const push = cause.kind === "event" && cause.event.kind === "pull_request.synchronize";
		const automatic = cause.kind === "policy" ? policyRequest(base, cause.asked) : { ...base, trigger: "automatic" as const };
		// The opener of the pull request pays for an automatic Review.
		const payer = openerOf(info);
		// A subscription is a person's request, so it also covers drafts, forks and Repos without a Repo config. The
		// person who subscribed pays for its Reviews.
		const subscription = push || cause.kind === "policy" ? await options.reviewSubscription(pr) : undefined;
		if (subscription) return { ...automatic, payer: subscription.payer ?? payer };
		if (config.kind !== "ok") return undefined;
		const trigger = config.config.review.trigger;
		const wanted = push ? trigger === "every-push" : trigger !== "manual";
		if (!wanted) return undefined;
		if (info.draft || info.fork) {
			await postTip(pr, info);
			return undefined;
		}
		return { ...automatic, payer };
	}

	/**
	 * The Review request of a Policy. A Policy that asks for a Review level gets a Review at that level, or at the Repo
	 * config level when that is deeper. That Review starts even when one of the head commit ran, and writes the same
	 * Check.
	 */
	function policyRequest(base: Omit<ReviewRequest, "trigger">, asked: AskedLevel | undefined): Omit<ReviewRequest, "payer"> {
		if (!asked) return { ...base, trigger: "automatic" };
		const { repo, pullRequest: info } = base;
		return {
			...base,
			level: deeper(asked.level, base.level ?? options.reviewLevel),
			trigger: "command",
			check: reviewRunName(repo, info.number, info.headSha),
		};
	}

	/**
	 * The pull request of a cause, and the request ID of its delivery. A Policy evaluates one head commit, so a closed
	 * pull request or a head commit that moved gives none.
	 */
	async function deliveryOf(pr: PullRequestRef, cause: ReviewCause): Promise<Delivery | undefined> {
		if (cause.kind === "event") return cause.event;
		if (cause.kind !== "policy") return cause;
		const current = await forge.getPullRequest(pr);
		if (!current.open || current.headSha !== cause.headSha) return undefined;
		return { pullRequest: pullRequestInfo(current), deliveryId: policyRequestId(pr, cause.headSha, cause.asked) };
	}

	/** Start a Review unless a Spend limit is reached, or the Spend left under a limit cannot pay for one Review. */
	async function startReview(request: ReviewRequest, limits: RepoSpendLimits): Promise<ReviewStartResult> {
		const { repo, pullRequest: info } = request;
		const ref: PullRequestRef = { repo, number: info.number };
		const account: SpendAccount = { agent: "review", repo: repoFullName(repo), pullRequest: info.number, baseRef: info.baseRef };
		const reviewLevel = request.level ?? options.reviewLevel;
		// The Durable runtime calls this check only when the Instance Credential may pay for the Review.
		const spendStopped = async (): Promise<boolean> => {
			const stop = await options.spend?.check(account, limits, { reviewLevel });
			if (!stop) return false;
			if (stop.skip) await options.review.skip(request, stop);
			else await postSpendNotice(forge, ref, "review", info.headSha, "a Review", stop);
			return true;
		};
		return resultOf(await options.review.start(await options.runtime(), request, spendStopped));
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

/** The pull request of a cause, and the request ID of its delivery. */
interface Delivery {
	readonly pullRequest: PullRequestInfo;
	readonly deliveryId: string;
}

/** The request ID of a Review that a Policy starts. The asked level and the replaced level make a new request. */
function policyRequestId(pr: PullRequestRef, headSha: string, asked: AskedLevel | undefined): string {
	const level = asked ? `/${asked.level}${asked.replaces ? `/after-${asked.replaces}` : ""}` : "";
	return `${repoFullName(pr.repo)}#${pr.number}/approvals/${headSha}${level}`;
}

/** The deeper of two Review levels. */
function deeper(a: ReviewLevel, b: ReviewLevel): ReviewLevel {
	return REVIEW_LEVELS.indexOf(a) >= REVIEW_LEVELS.indexOf(b) ? a : b;
}

function resultOf(result: StartRunResult): ReviewStartResult {
	if (result === "started" || result === "spend-stopped") return result;
	return "duplicate";
}

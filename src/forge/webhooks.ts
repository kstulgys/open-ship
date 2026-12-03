// Inbound side of the Forge module: verify a GitHub webhook delivery and turn it into a Forge event.
import { verify } from "@octokit/webhooks-methods";
import type { MergeGroupRef, PullRequest, RepoRef } from "./forge.ts";

export interface PullRequestInfo {
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly draft: boolean;
	/** The head branch lives in another repository. */
	readonly fork: boolean;
	readonly author: string;
	/** The account that opened the pull request is a bot. */
	readonly authorIsBot: boolean;
	readonly headRef: string;
	readonly headSha: string;
	readonly baseRef: string;
	readonly baseSha: string;
}

/** The pull request info of a pull request that the Forge read. */
export function pullRequestInfo(pr: PullRequest): PullRequestInfo {
	return {
		number: pr.number,
		title: pr.title,
		body: pr.body,
		draft: pr.draft,
		fork: pr.fork,
		author: pr.author,
		authorIsBot: pr.authorIsBot,
		headRef: pr.headRef,
		headSha: pr.headSha,
		baseRef: pr.baseRef,
		baseSha: pr.baseSha,
	};
}

/** The `pull_request` actions that Open Ship reads. */
export const PULL_REQUEST_ACTIONS = ["opened", "reopened", "ready_for_review", "synchronize"] as const;
export type PullRequestAction = (typeof PULL_REQUEST_ACTIONS)[number];

export type PullRequestEvent = {
	readonly kind: `pull_request.${PullRequestAction}`;
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly pullRequest: PullRequestInfo;
};

/** A label added to or removed from a pull request, by `sender`. */
export type LabelEvent = {
	readonly kind: "pull_request.labeled" | "pull_request.unlabeled";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly pullRequest: PullRequestInfo;
	readonly label: string;
	readonly sender: { readonly login: string; readonly isBot: boolean };
};

/** A check run that completed on a head commit, with the open pull requests of this Repo that it ran for. */
export type CheckRunEvent = {
	readonly kind: "check_run.completed";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly name: string;
	readonly headSha: string;
	/** GitHub's conclusion, such as `success`, `failure`, `timed_out` or `cancelled`. */
	readonly conclusion: string;
	readonly pullRequests: readonly number[];
};

/**
 * A person clicked the re-run button on a check run. GitHub sends this delivery only to the app that wrote the check,
 * so the check is one of the Instance's own. A check of a fork pull request has no `pullRequests`.
 */
export type CheckRerunEvent = {
	readonly kind: "check_run.rerequested";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly checkId: number;
	readonly name: string;
	/** The external ID that the Instance gave the check when it wrote it; empty when it has none. */
	readonly externalId: string;
	readonly headSha: string;
	readonly pullRequests: readonly number[];
	readonly sender: { readonly login: string; readonly isBot: boolean };
};

/**
 * A person clicked "Re-run all checks" on a check suite. GitHub sends this delivery only to the app that owns the
 * suite, so each check in it is one of the Instance's own. The suite of a fork pull request has no `pullRequests`.
 */
export type CheckSuiteRerunEvent = {
	readonly kind: "check_suite.rerequested";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly suiteId: number;
	readonly headSha: string;
	readonly pullRequests: readonly number[];
	readonly sender: { readonly login: string; readonly isBot: boolean };
};

/** A new review comment on a line of a pull request: a new thread, or a reply in one. */
export type ReviewCommentEvent = {
	readonly kind: "pull_request_review_comment.created";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly number: number;
	readonly comment: ReviewCommentInfo;
};

export interface ReviewCommentInfo extends CommentInfo {
	readonly path: string;
	/** The line on the new side of the diff; `null` when the comment is on the file or on a removed line. */
	readonly line: number | null;
	/** The first comment of the thread, for a reply. */
	readonly inReplyTo: number | undefined;
}

/** A push to a branch of the Repo. */
export type PushEvent = {
	readonly kind: "push";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly branch: string;
	/**
	 * Each path that the pushed commits add, change or remove; `undefined` when the delivery cannot list them all, as
	 * for a push of more commits than GitHub puts in one delivery.
	 */
	readonly files: readonly string[] | undefined;
};

/** GitHub lists at most this many commits in a `push` delivery. */
const MAX_PUSH_COMMITS = 2048;

/** The paths that the commits of a `push` delivery add, change or remove; `undefined` when it cannot list them all. */
function pushedFiles(commits: unknown): readonly string[] | undefined {
	if (!Array.isArray(commits) || commits.length >= MAX_PUSH_COMMITS) return undefined;
	const files = new Set<string>();
	for (const commit of commits) {
		for (const list of [commit?.added, commit?.modified, commit?.removed]) {
			if (!Array.isArray(list)) return undefined;
			for (const path of list) files.add(String(path));
		}
	}
	return [...files];
}

/** GitHub asks for the checks of a merge queue commit (a merge group). */
export type MergeGroupEvent = {
	readonly kind: "merge_group.checks_requested";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly group: MergeGroupRef;
};

/** A verified webhook delivery. `deliveryId` is the exactly-once key. */
export type ForgeEvent =
	| PullRequestEvent
	| {
			readonly kind: "pull_request.closed";
			readonly deliveryId: string;
			readonly repo: RepoRef;
			readonly pullRequest: PullRequestInfo;
	  }
	| LabelEvent
	| CheckRunEvent
	| CheckRerunEvent
	| CheckSuiteRerunEvent
	| PushEvent
	| MergeGroupEvent
	| ReviewCommentEvent
	| {
			readonly kind: "issue_comment.created";
			readonly deliveryId: string;
			readonly repo: RepoRef;
			/** The issue or pull request number. */
			readonly number: number;
			readonly isPullRequest: boolean;
			readonly comment: CommentInfo;
	  }
	| CommentChangeEvent
	| ReviewEvent
	| { readonly kind: "unhandled"; readonly deliveryId: string; readonly name: string };

/** A top-level comment was edited or deleted. `previousBody` is the body before the edit (the deleted body). */
export type CommentChangeEvent = {
	readonly kind: "issue_comment.edited" | "issue_comment.deleted";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly number: number;
	readonly isPullRequest: boolean;
	readonly comment: CommentInfo;
	readonly previousBody: string;
};

/** A person or bot submitted a review on a pull request, or a review was dismissed. */
export type ReviewEvent = {
	readonly kind: "pull_request_review.submitted" | "pull_request_review.dismissed";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly pullRequest: PullRequestInfo;
	readonly review: {
		readonly id: number;
		readonly author: string;
		readonly authorIsBot: boolean;
		readonly state: string;
		/** The text of the review; empty when it has none. */
		readonly body: string;
	};
};

export interface CommentInfo {
	readonly id: number;
	readonly body: string;
	readonly author: string;
	readonly authorIsBot: boolean;
}

export type WebhookResult =
	| { readonly ok: true; readonly event: ForgeEvent }
	| { readonly ok: false; readonly status: 400 | 401; readonly reason: string };

export type WebhookHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

function header(headers: WebhookHeaders, name: string): string | undefined {
	const value = headers[name.toLowerCase()];
	return Array.isArray(value) ? value[0] : (value as string | undefined);
}

/**
 * Verify the `X-Hub-Signature-256` header against the raw body, then parse the delivery. The body must be the exact
 * bytes GitHub sent: a re-serialized body does not verify.
 */
export async function readWebhook(secret: string, headers: WebhookHeaders, rawBody: string): Promise<WebhookResult> {
	const signature = header(headers, "x-hub-signature-256");
	let verified = false;
	try {
		verified = signature !== undefined && (await verify(secret, rawBody, signature));
	} catch {
		verified = false;
	}
	if (!verified) return { ok: false, status: 401, reason: "bad signature" };

	const deliveryId = header(headers, "x-github-delivery");
	const name = header(headers, "x-github-event");
	if (!deliveryId || !name) return { ok: false, status: 400, reason: "missing delivery or event header" };
	let payload: Record<string, any>;
	try {
		payload = JSON.parse(rawBody);
	} catch {
		return { ok: false, status: 400, reason: "body is not JSON" };
	}
	return { ok: true, event: toEvent(name, deliveryId, payload) };
}

/** Parse the `pull_request` object of a webhook payload. */
function toPullRequestInfo(pr: Record<string, any>): PullRequestInfo {
	const baseRepo = String(pr.base?.repo?.full_name ?? "");
	const headRepo = pr.head?.repo?.full_name;
	return {
		number: pr.number,
		title: pr.title ?? "",
		body: pr.body ?? "",
		draft: pr.draft === true,
		// A deleted fork has no head repository; it is still not this Repo.
		fork: typeof headRepo !== "string" || headRepo.toLowerCase() !== baseRepo.toLowerCase(),
		author: pr.user?.login ?? "",
		authorIsBot: pr.user?.type === "Bot",
		headRef: pr.head.ref,
		headSha: pr.head.sha,
		baseRef: pr.base.ref,
		baseSha: pr.base.sha,
	};
}

/** The branch name of a ref: `refs/heads/main` is `main`. */
function branchOf(ref: unknown): string {
	return String(ref ?? "").replace(/^refs\/heads\//, "");
}

function toEvent(name: string, deliveryId: string, payload: Record<string, any>): ForgeEvent {
	if (name === "pull_request" && (PULL_REQUEST_ACTIONS as readonly string[]).includes(payload.action)) {
		return {
			kind: `pull_request.${payload.action as PullRequestAction}`,
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			pullRequest: toPullRequestInfo(payload.pull_request),
		};
	}
	if (name === "pull_request" && payload.action === "closed") {
		return {
			kind: "pull_request.closed",
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			pullRequest: toPullRequestInfo(payload.pull_request),
		};
	}
	if (name === "pull_request" && (payload.action === "labeled" || payload.action === "unlabeled")) {
		return {
			kind: `pull_request.${payload.action as "labeled" | "unlabeled"}`,
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			pullRequest: toPullRequestInfo(payload.pull_request),
			label: String(payload.label?.name ?? ""),
			sender: { login: payload.sender?.login ?? "", isBot: payload.sender?.type === "Bot" },
		};
	}
	if (name === "check_run" && payload.action === "completed") {
		const check = payload.check_run;
		return {
			kind: "check_run.completed",
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			name: String(check.name ?? ""),
			headSha: String(check.head_sha ?? ""),
			conclusion: String(check.conclusion ?? ""),
			pullRequests: (check.pull_requests ?? []).map((p: { number: number }) => Number(p.number)),
		};
	}
	if (name === "merge_group" && payload.action === "checks_requested") {
		const group = payload.merge_group ?? {};
		return {
			kind: "merge_group.checks_requested",
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			group: { headSha: String(group.head_sha ?? ""), headRef: branchOf(group.head_ref), baseRef: branchOf(group.base_ref) },
		};
	}
	if (name === "check_run" && payload.action === "rerequested") {
		const check = payload.check_run;
		return {
			kind: "check_run.rerequested",
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			checkId: Number(check.id),
			name: String(check.name ?? ""),
			externalId: String(check.external_id ?? ""),
			headSha: String(check.head_sha ?? ""),
			pullRequests: (check.pull_requests ?? []).map((p: { number: number }) => Number(p.number)),
			sender: { login: payload.sender?.login ?? "", isBot: payload.sender?.type === "Bot" },
		};
	}
	if (name === "check_suite" && payload.action === "rerequested") {
		const suite = payload.check_suite;
		return {
			kind: "check_suite.rerequested",
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			suiteId: Number(suite.id),
			headSha: String(suite.head_sha ?? ""),
			pullRequests: (suite.pull_requests ?? []).map((p: { number: number }) => Number(p.number)),
			sender: { login: payload.sender?.login ?? "", isBot: payload.sender?.type === "Bot" },
		};
	}
	if (name === "pull_request_review_comment" && payload.action === "created") {
		const comment = payload.comment;
		return {
			kind: "pull_request_review_comment.created",
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			number: payload.pull_request.number,
			comment: {
				id: comment.id,
				body: comment.body ?? "",
				author: comment.user?.login ?? "",
				authorIsBot: comment.user?.type === "Bot",
				path: String(comment.path ?? ""),
				line: typeof comment.line === "number" ? comment.line : null,
				inReplyTo: typeof comment.in_reply_to_id === "number" ? comment.in_reply_to_id : undefined,
			},
		};
	}
	if (name === "push" && typeof payload.ref === "string" && payload.ref.startsWith("refs/heads/") && payload.deleted !== true) {
		return {
			kind: "push",
			deliveryId,
			repo: { owner: payload.repository.owner.login ?? payload.repository.owner.name, name: payload.repository.name },
			branch: payload.ref.slice("refs/heads/".length),
			files: pushedFiles(payload.commits),
		};
	}
	if (name === "issue_comment" && payload.action === "created") {
		const comment = payload.comment;
		return {
			kind: "issue_comment.created",
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			number: payload.issue.number,
			isPullRequest: payload.issue.pull_request != null,
			comment: {
				id: comment.id,
				body: comment.body ?? "",
				author: comment.user?.login ?? "",
				authorIsBot: comment.user?.type === "Bot",
			},
		};
	}
	if (name === "issue_comment" && (payload.action === "edited" || payload.action === "deleted")) {
		const comment = payload.comment;
		const body = comment.body ?? "";
		return {
			kind: `issue_comment.${payload.action as "edited" | "deleted"}`,
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			number: payload.issue.number,
			isPullRequest: payload.issue.pull_request != null,
			comment: { id: comment.id, body, author: comment.user?.login ?? "", authorIsBot: comment.user?.type === "Bot" },
			previousBody: payload.action === "edited" ? String(payload.changes?.body?.from ?? "") : body,
		};
	}
	if (name === "pull_request_review" && (payload.action === "submitted" || payload.action === "dismissed")) {
		const review = payload.review ?? {};
		return {
			kind: `pull_request_review.${payload.action as "submitted" | "dismissed"}`,
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			pullRequest: toPullRequestInfo(payload.pull_request),
			review: {
				id: review.id,
				author: review.user?.login ?? "",
				authorIsBot: review.user?.type === "Bot",
				state: String(review.state ?? "").toLowerCase(),
				body: String(review.body ?? ""),
			},
		};
	}
	return { kind: "unhandled", deliveryId, name: payload.action ? `${name}.${payload.action}` : name };
}

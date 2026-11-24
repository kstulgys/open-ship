// Inbound side of the Forge module: verify a GitHub webhook delivery and turn it into a Forge event.
import { verify } from "@octokit/webhooks-methods";
import type { RepoRef } from "./forge.ts";

export interface PullRequestInfo {
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly draft: boolean;
	/** The head branch lives in another repository. */
	readonly fork: boolean;
	readonly author: string;
	readonly headRef: string;
	readonly headSha: string;
	readonly baseRef: string;
	readonly baseSha: string;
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

/** A new top-level comment on a pull request. */
export type CommentEvent = {
	readonly kind: "issue_comment.created";
	readonly deliveryId: string;
	readonly repo: RepoRef;
	readonly pullNumber: number;
	readonly comment: {
		readonly id: number;
		readonly body: string;
		readonly author: string;
		/** The author is a bot or a GitHub App. */
		readonly authorIsBot: boolean;
	};
};

/** A verified webhook delivery. `deliveryId` is the exactly-once key. */
export type ForgeEvent =
	| PullRequestEvent
	| CommentEvent
	| { readonly kind: "unhandled"; readonly deliveryId: string; readonly name: string };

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

function repoOf(payload: Record<string, any>): RepoRef {
	return { owner: payload.repository.owner.login, name: payload.repository.name };
}

/** Parse the `pull_request` object of a webhook payload or of a REST response. */
export function toPullRequestInfo(pr: Record<string, any>): PullRequestInfo {
	const baseRepo = pr.base?.repo?.full_name;
	const headRepo = pr.head?.repo?.full_name;
	return {
		number: pr.number,
		title: pr.title ?? "",
		body: pr.body ?? "",
		draft: pr.draft === true,
		fork: typeof headRepo !== "string" || headRepo.toLowerCase() !== String(baseRepo).toLowerCase(),
		author: pr.user?.login ?? "",
		headRef: pr.head.ref,
		headSha: pr.head.sha,
		baseRef: pr.base.ref,
		baseSha: pr.base.sha,
	};
}

function toEvent(name: string, deliveryId: string, payload: Record<string, any>): ForgeEvent {
	if (name === "pull_request" && (PULL_REQUEST_ACTIONS as readonly string[]).includes(payload.action)) {
		return {
			kind: `pull_request.${payload.action as PullRequestAction}`,
			deliveryId,
			repo: repoOf(payload),
			pullRequest: toPullRequestInfo(payload.pull_request),
		};
	}
	if (name === "issue_comment" && payload.action === "created" && payload.issue?.pull_request) {
		const user = payload.comment.user ?? {};
		return {
			kind: "issue_comment.created",
			deliveryId,
			repo: repoOf(payload),
			pullNumber: payload.issue.number,
			comment: {
				id: payload.comment.id,
				body: payload.comment.body ?? "",
				author: user.login ?? "",
				authorIsBot: user.type === "Bot" || String(user.login ?? "").endsWith("[bot]"),
			},
		};
	}
	return { kind: "unhandled", deliveryId, name: payload.action ? `${name}.${payload.action}` : name };
}

// Inbound side of the Forge module: verify a GitHub webhook delivery and turn it into a Forge event.
import { verify } from "@octokit/webhooks-methods";
import type { RepoRef } from "./forge.ts";

export interface PullRequestInfo {
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly draft: boolean;
	readonly author: string;
	readonly headRef: string;
	readonly headSha: string;
	readonly baseRef: string;
	readonly baseSha: string;
}

/** A verified webhook delivery. `deliveryId` is the exactly-once key. */
export type ForgeEvent =
	| {
			readonly kind: "pull_request.opened";
			readonly deliveryId: string;
			readonly repo: RepoRef;
			readonly pullRequest: PullRequestInfo;
	  }
	| {
			readonly kind: "issue_comment.created";
			readonly deliveryId: string;
			readonly repo: RepoRef;
			/** The issue or pull request number. */
			readonly number: number;
			readonly isPullRequest: boolean;
			readonly comment: CommentInfo;
	  }
	| { readonly kind: "unhandled"; readonly deliveryId: string; readonly name: string };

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

function toEvent(name: string, deliveryId: string, payload: Record<string, any>): ForgeEvent {
	if (name === "pull_request" && payload.action === "opened") {
		const pr = payload.pull_request;
		return {
			kind: "pull_request.opened",
			deliveryId,
			repo: { owner: payload.repository.owner.login, name: payload.repository.name },
			pullRequest: {
				number: pr.number,
				title: pr.title ?? "",
				body: pr.body ?? "",
				draft: pr.draft === true,
				author: pr.user?.login ?? "",
				headRef: pr.head.ref,
				headSha: pr.head.sha,
				baseRef: pr.base.ref,
				baseSha: pr.base.sha,
			},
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
	return { kind: "unhandled", deliveryId, name: payload.action ? `${name}.${payload.action}` : name };
}

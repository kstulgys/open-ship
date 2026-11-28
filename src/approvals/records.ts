// The durable records of Approvals are kept per pull request, under one key prefix.
import type { PullRequestRef } from "../forge/forge.ts";

/** The key prefix of the Approvals records of a pull request: `owner/repo#n`. */
export function pullRequestKey(ref: PullRequestRef): string {
	return `${ref.repo.owner}/${ref.repo.name}#${ref.number}`;
}

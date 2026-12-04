// What an Approvals evaluation reads and records. The facts of Approvals (the `@open-ship approve` comments, the vouched
// commits, Withheld, the head commits evaluated) are typed state of the `PullRequestApprovals` aggregate. The records of
// the Classifier runs and the Reviews that an evaluation reads stay on the pull request aggregate, read through
// `recordOf`.
import type { PullRequestRef } from "../forge/forge.ts";
import type { Json } from "../runs/workflow.ts";
import type { ApprovalsFact, ApprovalsState } from "./approvals-state.ts";

/** The key prefix of the Approvals records of a pull request: `owner/repo#n`. */
export function pullRequestKey(ref: PullRequestRef): string {
	return `${ref.repo.owner}/${ref.repo.name}#${ref.number}`;
}

/** One evaluation of the Policy for one pull request, as the parts of an evaluation see it. */
export interface ApprovalsRun {
	/** The Run name: `owner/repo#n/approvals/<head sha>/<request ID>`. */
	readonly runName: string;
	/** The time on the Instance clock, in epoch milliseconds. */
	now(): number;
	/** The record of a Classifier run or a Review (`recordOf`); `null` for none. */
	readRecord(key: string): Promise<Json>;
	/** The facts of Approvals on the pull request, as they are now. */
	facts(): Promise<ApprovalsState>;
	/** Record a fact of Approvals on the pull request. */
	record(fact: ApprovalsFact): Promise<void>;
}

/** Where the facts of Approvals of each pull request are kept. */
export interface ApprovalsFacts {
	read(ref: PullRequestRef): Promise<ApprovalsState>;
	record(ref: PullRequestRef, fact: ApprovalsFact): Promise<void>;
}

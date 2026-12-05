// What an Approvals evaluation reads and records. The facts of Approvals (the `@open-ship approve` comments, the vouched
// commits, Withheld, the head commits evaluated) are typed state of the `PullRequestApprovals` aggregate. An evaluation
// also reads what the Review Runs and the Classifier runs recorded, each from its own aggregates.
import type { PullRequestRef } from "../forge/forge.ts";
import type { ReviewRecords } from "../review/result.ts";
import type { ClassifierRecords } from "./classifiers.ts";
import type { ApprovalsFact, ApprovalsState } from "./approvals-state.ts";

/** The key prefix of the Approvals records of a pull request: `owner/repo#n`. */
export function pullRequestKey(ref: PullRequestRef): string {
	return `${ref.repo.owner}/${ref.repo.name}#${ref.number}`;
}

/** The pull request of a key `owner/repo#n`; `undefined` for another text. */
export function pullRequestOfKey(key: string): PullRequestRef | undefined {
	const match = /^([^/#]+)\/([^/#]+)#(\d+)$/.exec(key);
	return match ? { repo: { owner: match[1]!, name: match[2]! }, number: Number(match[3]) } : undefined;
}

/** One evaluation of the Policy for one pull request, as the parts of an evaluation see it. */
export interface ApprovalsRun {
	/** The Run name: `owner/repo#n/approvals/<head sha>/<request ID>`. */
	readonly runName: string;
	/** The time on the Instance clock, in epoch milliseconds. */
	now(): number;
	/** What the Review Runs recorded. */
	readonly reviews: ReviewRecords;
	/** What the Classifier runs stored. */
	readonly classifiers: ClassifierRecords;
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

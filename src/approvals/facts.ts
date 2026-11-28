// The facts about the people of a pull request that a Policy reads: who opened it, who wrote its commits, who approved
// the head commit (with a review or with `@open-ship approve`), who requests changes, and the members of teams. With
// `reuse`, the approvals that counted on the earlier head commit too.
import { canWrite, type Forge, type Permission, type PullRequestRef, type SubmittedReview } from "../forge/forge.ts";
import type { CommentApprovals } from "./commands.ts";
import type { Person, PullRequestFacts } from "./evaluate.ts";
import type { Approvals, HeldRecord } from "./reuse.ts";

/**
 * The facts of the pull request `ref`, from its `reviews` and `commentApprovals`, and the approvals that count:
 * `head` on the head commit, `earlier` the ones that `held` kept from the earlier head commit.
 */
export async function gatherFacts(
	forge: Forge,
	ref: PullRequestRef,
	pr: { author: string; authorIsBot: boolean; headSha: string; baseRef: string; commits: number },
	files: PullRequestFacts["files"],
	reviews: readonly SubmittedReview[],
	classifier: PullRequestFacts["classifier"],
	commentApprovals: CommentApprovals,
	held: HeldRecord | null,
): Promise<{ facts: PullRequestFacts; head: Approvals; earlier: Approvals & { approvers: Person[] } }> {
	const permissions = new Map<string, Promise<Permission>>();
	const permission = (login: string) => {
		const key = login.toLowerCase();
		let found = permissions.get(key);
		if (!found) permissions.set(key, (found = forge.getPermission(ref.repo, login)));
		return found;
	};
	const teams = new Map<string, Promise<ReadonlySet<string>>>();
	const members = (org: string, team: string) => {
		const key = `${org}/${team}`.toLowerCase();
		let found = teams.get(key);
		if (!found) {
			found = forge.listTeamMembers(org, team).then((logins) => new Set(logins.map((l) => l.toLowerCase())));
			teams.set(key, found);
		}
		return found;
	};

	const opener: Person = { login: pr.author, isBot: pr.authorIsBot };
	const authors = new Set([pr.author, ...(await forge.listCommitAuthors(ref))].map((l) => l.toLowerCase()));

	// The latest approving or change-requesting review of each person decides; comments do not change it.
	const latest = new Map<string, SubmittedReview>();
	for (const review of reviews) {
		if (review.mine || review.state === "commented") continue;
		latest.set(review.author.toLowerCase(), review);
	}
	const approvers: Person[] = [];
	const changesRequestedBy: string[] = [];
	const head: Approvals = { reviews: [], comments: [] };
	// Approvals that counted on the earlier head commit. A dismissed one, or one that a later review replaced, is
	// never kept: only the latest review of each person can be.
	const earlier: Approvals & { approvers: Person[] } = { reviews: [], comments: [], approvers: [] };
	const keptReviews = new Set(held?.reviews ?? []);
	for (const review of latest.values()) {
		const counts = review.authorIsBot || canWrite(await permission(review.author));
		if (!counts) continue;
		if (review.state === "approved" && review.commitId === pr.headSha) {
			const at = review.submittedAt === undefined ? Number.NaN : Date.parse(review.submittedAt);
			approvers.push({ login: review.author, isBot: review.authorIsBot, ...(!Number.isNaN(at) && { approvedAt: at }) });
			head.reviews.push(review.id);
		} else if (review.state === "approved" && keptReviews.has(review.id)) {
			const at = review.submittedAt === undefined ? Number.NaN : Date.parse(review.submittedAt);
			earlier.approvers.push({ login: review.author, isBot: review.authorIsBot, ...(!Number.isNaN(at) && { approvedAt: at }) });
			earlier.reviews.push(review.id);
		} else if (review.state === "changes_requested") changesRequestedBy.push(review.author);
	}
	// `@open-ship approve` fills a Seat for its author on the commit it names, while the comment stands unchanged.
	const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
	const keptComments = new Set(held?.comments ?? []);
	for (const [id, approval] of Object.entries(commentApprovals)) {
		const onHead = pr.headSha.toLowerCase().startsWith(approval.sha);
		if (!onHead && !keptComments.has(id)) continue;
		if (changesRequestedBy.some((l) => same(l, approval.author))) continue;
		if (!canWrite(await permission(approval.author))) continue;
		const person: Person = { login: approval.author, isBot: false, ...(approval.at !== undefined && { approvedAt: approval.at }) };
		if (onHead) {
			head.comments.push(id);
			if (!approvers.some((a) => same(a.login, approval.author))) approvers.push(person);
		} else {
			earlier.comments.push(id);
			if (!earlier.approvers.some((a) => same(a.login, approval.author))) earlier.approvers.push(person);
		}
	}
	earlier.approvers = earlier.approvers.filter((e) => !approvers.some((a) => same(a.login, e.login)));
	// `pr/approved_by` holds the people who approved; an author or a bot never counts there.
	const approvedBy = approvers.filter((a) => !a.isBot && !authors.has(a.login.toLowerCase()));
	// A person with write access who opens a pull request fills one Seat, unless a People list excludes the authors.
	if (
		!opener.isBot &&
		!approvers.some((a) => a.login.toLowerCase() === opener.login.toLowerCase()) &&
		canWrite(await permission(opener.login))
	) {
		approvers.push(opener);
	}
	return {
		facts: {
			files,
			opener,
			authors,
			approvers,
			changesRequestedBy,
			members,
			baseRef: pr.baseRef,
			commits: pr.commits,
			approvedBy,
			classifier,
		},
		head,
		earlier,
	};
}

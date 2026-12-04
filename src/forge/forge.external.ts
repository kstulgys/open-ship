// The Forge as an External System of the Domain model: the outbound calls that policies and sagas make to the git host.
// Each op takes the Instance id, so one adapter serves every Instance of an Instance stack. File and git ops
// (`downloadCommit`, `exportBranch`, `releaseBranch`, `pushCommits`) are not ops: their values are folders and bundles,
// not JSON, so they stay on the host that runs the Review checkout or the Steward workspace.
//
// An op that fails gives `ForgeFailed`, which keeps what the engines read of an error: the message, the HTTP status,
// the network code, and the detail of a `ForgeAccessError`. `forgeOf` turns the ops back into the `Forge` interface, so
// the engines keep their `Forge` parameter.
import * as Domain from "@alchemy.run/domain";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { ForgeAccessError } from "../shared/errors.ts";
import type { Forge as ForgeApi } from "./forge.ts";

const Instance = Schema.String;
const RepoRef = Schema.Struct({ owner: Schema.String, name: Schema.String });
const PullRequestRef = Schema.Struct({ repo: RepoRef, number: Schema.Number });
const MergeGroupRef = Schema.Struct({ headSha: Schema.String, headRef: Schema.String, baseRef: Schema.String });
const CheckStatus = Schema.Literals(["queued", "in_progress", "completed"]);
const CheckConclusion = Schema.Literals(["neutral", "success", "failure", "cancelled", "skipped", "action_required"]);
const CheckOutput = Schema.Struct({ title: Schema.String, summary: Schema.String, text: Schema.optional(Schema.String) });
const CheckRun = Schema.Struct({
	id: Schema.Number,
	name: Schema.String,
	headSha: Schema.String,
	externalId: Schema.optional(Schema.String),
	status: CheckStatus,
	conclusion: Schema.optional(CheckConclusion),
	output: Schema.optional(CheckOutput),
});
const CreateCheck = Schema.Struct({
	name: Schema.String,
	headSha: Schema.String,
	externalId: Schema.String,
	status: CheckStatus,
	conclusion: Schema.optional(CheckConclusion),
	output: Schema.optional(CheckOutput),
});
const UpdateCheck = Schema.Struct({ status: Schema.optional(CheckStatus), conclusion: Schema.optional(CheckConclusion), output: Schema.optional(CheckOutput) });
const ReviewComment = Schema.Struct({ path: Schema.String, line: Schema.Number, body: Schema.String });
const PostReview = Schema.Struct({ commitId: Schema.String, body: Schema.String, comments: Schema.Array(ReviewComment) });
const PostedReview = Schema.Struct({ id: Schema.Number, body: Schema.String });
const SubmittedReview = Schema.Struct({
	id: Schema.Number,
	author: Schema.String,
	authorIsBot: Schema.Boolean,
	mine: Schema.Boolean,
	state: Schema.Literals(["approved", "changes_requested", "commented", "dismissed"]),
	commitId: Schema.String,
	body: Schema.String,
	submittedAt: Schema.optional(Schema.String),
});
const PostApproval = Schema.Struct({ commitId: Schema.String, body: Schema.String });
const Permission = Schema.Literals(["admin", "maintain", "write", "triage", "read", "none"]);
const PullRequest = Schema.Struct({
	number: Schema.Number,
	title: Schema.String,
	body: Schema.String,
	draft: Schema.Boolean,
	open: Schema.Boolean,
	merged: Schema.optional(Schema.Boolean),
	author: Schema.String,
	authorIsBot: Schema.Boolean,
	headRef: Schema.String,
	headSha: Schema.String,
	fork: Schema.Boolean,
	baseRef: Schema.String,
	baseSha: Schema.String,
	mergeable: Schema.optional(Schema.NullOr(Schema.Boolean)),
	changedFiles: Schema.Number,
	commits: Schema.Number,
});
const CheckFailure = Schema.Struct({ name: Schema.String, summary: Schema.String, log: Schema.String, jobId: Schema.optional(Schema.Number) });
const ReviewThreadComment = Schema.Struct({ id: Schema.optional(Schema.Number), author: Schema.String, body: Schema.String, mine: Schema.Boolean });
const ReviewThread = Schema.Struct({
	id: Schema.String,
	path: Schema.String,
	line: Schema.Number,
	resolved: Schema.Boolean,
	comments: Schema.Array(ReviewThreadComment),
});
const IssueComment = Schema.Struct({ id: Schema.Number, body: Schema.String, author: Schema.String });
const OpenPullRequest = Schema.Struct({ number: Schema.Number, headSha: Schema.String });
const CommitDiff = Schema.Struct({ diff: Schema.String, linear: Schema.Boolean });
const CommentReaction = Schema.Literals(["eyes", "confused"]);

/**
 * A Forge call failed. `status`: the HTTP status, when the Forge answered one. `code`: the network error code, such as
 * `ECONNRESET`. `access`: the detail of a `ForgeAccessError` (the Instance could not get access to the Forge).
 */
export class ForgeFailed extends Domain.Rejection("ForgeFailed", {
	message: Schema.String,
	status: Schema.optional(Schema.Number),
	code: Schema.optional(Schema.String),
	access: Schema.optional(Schema.String),
}) {}

const error = ForgeFailed;

/** The outbound Forge. The name of the External System is `Forge`; the engines' interface of the same name is `ForgeApi` here. */
export class Forge extends Domain.ExternalSystem("Forge", {
	getPullRequestDiff: { args: { instance: Instance, pr: PullRequestRef }, success: Schema.String, error },
	findCheck: { args: { instance: Instance, repo: RepoRef, headSha: Schema.String, externalId: Schema.String }, success: Schema.UndefinedOr(CheckRun), error },
	listSuiteChecks: { args: { instance: Instance, repo: RepoRef, suiteId: Schema.Number }, success: Schema.Array(CheckRun), error },
	createCheck: { args: { instance: Instance, repo: RepoRef, check: CreateCheck }, success: CheckRun, error },
	updateCheck: { args: { instance: Instance, repo: RepoRef, checkId: Schema.Number, change: UpdateCheck }, success: CheckRun, error },
	listReviews: { args: { instance: Instance, pr: PullRequestRef }, success: Schema.Array(PostedReview), error },
	postReview: { args: { instance: Instance, pr: PullRequestRef, review: PostReview }, success: PostedReview, error },
	getPullRequest: { args: { instance: Instance, pr: PullRequestRef }, success: PullRequest, error },
	getPermission: { args: { instance: Instance, repo: RepoRef, login: Schema.String }, success: Permission, error },
	listCheckFailures: { args: { instance: Instance, repo: RepoRef, headSha: Schema.String }, success: Schema.Array(CheckFailure), error },
	rerunJob: { args: { instance: Instance, repo: RepoRef, jobId: Schema.Number }, error },
	listComments: { args: { instance: Instance, pr: PullRequestRef }, success: Schema.Array(IssueComment), error },
	postComment: { args: { instance: Instance, pr: PullRequestRef, body: Schema.String }, success: IssueComment, error },
	getBranchSha: { args: { instance: Instance, repo: RepoRef, branch: Schema.String }, success: Schema.String, error },
	getCommitDiff: { args: { instance: Instance, repo: RepoRef, base: Schema.String, head: Schema.String }, success: Schema.UndefinedOr(CommitDiff), error },
	containsCommit: { args: { instance: Instance, repo: RepoRef, sha: Schema.String, commit: Schema.String }, success: Schema.Boolean, error },
	readFile: { args: { instance: Instance, repo: RepoRef, path: Schema.String, ref: Schema.String }, success: Schema.UndefinedOr(Schema.String), error },
	listFiles: { args: { instance: Instance, repo: RepoRef, ref: Schema.String }, success: Schema.UndefinedOr(Schema.Array(Schema.String)), error },
	editComment: { args: { instance: Instance, repo: RepoRef, commentId: Schema.Number, body: Schema.String }, success: IssueComment, error },
	getDefaultBranch: { args: { instance: Instance, repo: RepoRef }, success: Schema.String, error },
	listSubmittedReviews: { args: { instance: Instance, pr: PullRequestRef }, success: Schema.Array(SubmittedReview), error },
	postApproval: { args: { instance: Instance, pr: PullRequestRef, approval: PostApproval }, success: SubmittedReview, error },
	dismissReview: { args: { instance: Instance, pr: PullRequestRef, reviewId: Schema.Number, message: Schema.String }, error },
	listOpenPullRequests: { args: { instance: Instance, repo: RepoRef }, success: Schema.Array(OpenPullRequest), error },
	listOpenPullRequestsWithHead: { args: { instance: Instance, repo: RepoRef, sha: Schema.String }, success: Schema.Array(Schema.Number), error },
	listCommitAuthors: { args: { instance: Instance, pr: PullRequestRef }, success: Schema.Array(Schema.String), error },
	listTeamMembers: { args: { instance: Instance, org: Schema.String, team: Schema.String }, success: Schema.Array(Schema.String), error },
	listReviewThreads: { args: { instance: Instance, pr: PullRequestRef }, success: Schema.Array(ReviewThread), error },
	replyToReviewComment: { args: { instance: Instance, pr: PullRequestRef, commentId: Schema.Number, body: Schema.String }, error },
	resolveReviewThread: { args: { instance: Instance, pr: PullRequestRef, threadId: Schema.String }, error },
	unresolveReviewThread: { args: { instance: Instance, pr: PullRequestRef, threadId: Schema.String }, error },
	listMergeGroupPullRequests: { args: { instance: Instance, repo: RepoRef, group: MergeGroupRef }, success: Schema.Array(Schema.Number), error },
	addLabel: { args: { instance: Instance, pr: PullRequestRef, label: Schema.String }, error },
	removeLabel: { args: { instance: Instance, pr: PullRequestRef, label: Schema.String }, error },
	addReaction: { args: { instance: Instance, repo: RepoRef, commentId: Schema.Number, reaction: CommentReaction }, error },
}) {}

/** The service of the Forge External System in the requirements of an Effect or a Layer. */
export type ForgeSystem = typeof Forge extends Context.Key<infer I, unknown> ? I : never;

/** What the Forge External System can do, as an adapter gives it. */
export type ForgeOps = Context.Service.Shape<typeof Forge>;

/** The `Forge` methods that are not ops of the External System: they stay on the host that calls them. */
export type LocalForgeOps = Pick<ForgeApi, "downloadCommit" | "exportBranch" | "releaseBranch" | "pushCommits">;

/** `ForgeFailed` for an error that a Forge call threw. */
export function forgeFailed(error: unknown): ForgeFailed {
	const { status, code } = (typeof error === "object" && error !== null ? error : {}) as { status?: unknown; code?: unknown };
	return new ForgeFailed({
		message: error instanceof Error ? error.message : String(error),
		...(typeof status === "number" && { status }),
		...(typeof code === "string" && { code }),
		...(error instanceof ForgeAccessError && { access: error.detail }),
	});
}

/** The error that a Forge call threw, as the engines read it: a `ForgeAccessError`, or an `Error` with its status and code. */
export function forgeErrorOf(failed: ForgeFailed): Error {
	if (failed.access !== undefined) {
		const head = failed.message.endsWith(`: ${failed.access}`) ? failed.message.slice(0, -(failed.access.length + 2)) : failed.message;
		return new ForgeAccessError(head, failed.access);
	}
	const error = new Error(failed.message) as Error & { status?: number; code?: string };
	if (failed.status !== undefined) error.status = failed.status;
	if (failed.code !== undefined) error.code = failed.code;
	return error;
}

/**
 * The ops of the Forge External System over the `Forge` object of each Instance. `forgeOfInstance` finds that object:
 * `GitHubForgeLive` takes it from the Instance runtimes, and a test stub gives a fake Forge.
 */
export function forgeAdapter<E>(forgeOfInstance: (instance: string) => Effect.Effect<ForgeApi, E>): ForgeOps {
	const call =
		<A, R>(run: (forge: ForgeApi, args: A) => Promise<R>) =>
		(args: A & { readonly instance: string }) =>
			Effect.flatMap(Effect.mapError(forgeOfInstance(args.instance), forgeFailed), (forge) => Effect.tryPromise({ try: () => run(forge, args), catch: forgeFailed }));
	return {
		getPullRequestDiff: call((f, a) => f.getPullRequestDiff(a.pr)),
		findCheck: call((f, a) => f.findCheck(a.repo, a.headSha, a.externalId)),
		listSuiteChecks: call((f, a) => f.listSuiteChecks(a.repo, a.suiteId)),
		createCheck: call((f, a) => f.createCheck(a.repo, a.check)),
		updateCheck: call((f, a) => f.updateCheck(a.repo, a.checkId, a.change)),
		listReviews: call((f, a) => f.listReviews(a.pr)),
		postReview: call((f, a) => f.postReview(a.pr, a.review)),
		getPullRequest: call((f, a) => f.getPullRequest(a.pr)),
		getPermission: call((f, a) => f.getPermission(a.repo, a.login)),
		listCheckFailures: call((f, a) => f.listCheckFailures(a.repo, a.headSha)),
		rerunJob: call((f, a) => f.rerunJob(a.repo, a.jobId)),
		listComments: call((f, a) => f.listComments(a.pr)),
		postComment: call((f, a) => f.postComment(a.pr, a.body)),
		getBranchSha: call((f, a) => f.getBranchSha(a.repo, a.branch)),
		getCommitDiff: call((f, a) => f.getCommitDiff(a.repo, a.base, a.head)),
		containsCommit: call((f, a) => f.containsCommit(a.repo, a.sha, a.commit)),
		readFile: call((f, a) => f.readFile(a.repo, a.path, a.ref)),
		listFiles: call((f, a) => f.listFiles(a.repo, a.ref)),
		editComment: call((f, a) => f.editComment(a.repo, a.commentId, a.body)),
		getDefaultBranch: call((f, a) => f.getDefaultBranch(a.repo)),
		listSubmittedReviews: call((f, a) => f.listSubmittedReviews(a.pr)),
		postApproval: call((f, a) => f.postApproval(a.pr, a.approval)),
		dismissReview: call((f, a) => f.dismissReview(a.pr, a.reviewId, a.message)),
		listOpenPullRequests: call((f, a) => f.listOpenPullRequests(a.repo)),
		listOpenPullRequestsWithHead: call((f, a) => f.listOpenPullRequestsWithHead(a.repo, a.sha)),
		listCommitAuthors: call((f, a) => f.listCommitAuthors(a.pr)),
		listTeamMembers: call((f, a) => f.listTeamMembers(a.org, a.team)),
		listReviewThreads: call((f, a) => f.listReviewThreads(a.pr)),
		replyToReviewComment: call((f, a) => f.replyToReviewComment(a.pr, a.commentId, a.body)),
		resolveReviewThread: call((f, a) => f.resolveReviewThread(a.pr, a.threadId)),
		unresolveReviewThread: call((f, a) => f.unresolveReviewThread(a.pr, a.threadId)),
		listMergeGroupPullRequests: call((f, a) => f.listMergeGroupPullRequests(a.repo, a.group)),
		addLabel: call((f, a) => f.addLabel(a.pr, a.label)),
		removeLabel: call((f, a) => f.removeLabel(a.pr, a.label)),
		addReaction: call((f, a) => f.addReaction(a.repo, a.commentId, a.reaction)),
	} as ForgeOps;
}

/**
 * The `Forge` of an Instance over the Forge External System, for an engine that a saga or a policy runs: each method
 * calls its op and throws the error that the op gave, as `forgeErrorOf` rebuilds it. `local` gives the file and git
 * ops, which stay on this host.
 */
export const forgeOf = (instance: string, local: LocalForgeOps): Effect.Effect<ForgeApi, never, ForgeSystem | RuntimeContext> =>
	Effect.gen(function* () {
		const ops = yield* Forge;
		const context = yield* Effect.context<RuntimeContext>();
		// The op schemas give a key that a value leaves out as a missing key, where the interface has the key with
		// `undefined` (as `CheckRun.externalId`). The engines read both the same way, so the value goes back as it is.
		const run = async (effect: Effect.Effect<unknown, ForgeFailed, RuntimeContext>): Promise<never> => {
			const exit = await Effect.runPromiseExit(Effect.provideContext(effect, context));
			if (Exit.isSuccess(exit)) return exit.value as never;
			const failed = Cause.findError(exit.cause);
			if (failed._tag === "Success") throw forgeErrorOf(failed.success);
			throw Cause.squash(exit.cause);
		};
		return {
			getPullRequestDiff: (pr) => run(ops.getPullRequestDiff({ instance, pr })),
			downloadCommit: (repo, sha, destination) => local.downloadCommit(repo, sha, destination),
			findCheck: (repo, headSha, externalId) => run(ops.findCheck({ instance, repo, headSha, externalId })),
			listSuiteChecks: (repo, suiteId) => run(ops.listSuiteChecks({ instance, repo, suiteId })),
			createCheck: (repo, check) => run(ops.createCheck({ instance, repo, check })),
			updateCheck: (repo, checkId, change) => run(ops.updateCheck({ instance, repo, checkId, change })),
			listReviews: (pr) => run(ops.listReviews({ instance, pr })),
			postReview: (pr, review) => run(ops.postReview({ instance, pr, review })),
			getPullRequest: (pr) => run(ops.getPullRequest({ instance, pr })),
			getPermission: (repo, login) => run(ops.getPermission({ instance, repo, login })),
			listCheckFailures: (repo, headSha) => run(ops.listCheckFailures({ instance, repo, headSha })),
			rerunJob: (repo, jobId) => run(ops.rerunJob({ instance, repo, jobId })),
			listComments: (pr) => run(ops.listComments({ instance, pr })),
			postComment: (pr, body) => run(ops.postComment({ instance, pr, body })),
			getBranchSha: (repo, branch) => run(ops.getBranchSha({ instance, repo, branch })),
			getCommitDiff: (repo, base, head) => run(ops.getCommitDiff({ instance, repo, base, head })),
			containsCommit: (repo, sha, commit) => run(ops.containsCommit({ instance, repo, sha, commit })),
			exportBranch: (repo, branch, sha) => local.exportBranch(repo, branch, sha),
			releaseBranch: (repo, branch) => local.releaseBranch(repo, branch),
			pushCommits: (repo, push) => local.pushCommits(repo, push),
			readFile: (repo, path, ref) => run(ops.readFile({ instance, repo, path, ref })),
			listFiles: (repo, ref) => run(ops.listFiles({ instance, repo, ref })),
			editComment: (repo, commentId, body) => run(ops.editComment({ instance, repo, commentId, body })),
			getDefaultBranch: (repo) => run(ops.getDefaultBranch({ instance, repo })),
			listSubmittedReviews: (pr) => run(ops.listSubmittedReviews({ instance, pr })),
			postApproval: (pr, approval) => run(ops.postApproval({ instance, pr, approval })),
			dismissReview: (pr, reviewId, message) => run(ops.dismissReview({ instance, pr, reviewId, message })),
			listOpenPullRequests: (repo) => run(ops.listOpenPullRequests({ instance, repo })),
			listOpenPullRequestsWithHead: (repo, sha) => run(ops.listOpenPullRequestsWithHead({ instance, repo, sha })),
			listCommitAuthors: (pr) => run(ops.listCommitAuthors({ instance, pr })),
			listTeamMembers: (org, team) => run(ops.listTeamMembers({ instance, org, team })),
			listReviewThreads: (pr) => run(ops.listReviewThreads({ instance, pr })),
			replyToReviewComment: (pr, commentId, body) => run(ops.replyToReviewComment({ instance, pr, commentId, body })),
			resolveReviewThread: (pr, threadId) => run(ops.resolveReviewThread({ instance, pr, threadId })),
			unresolveReviewThread: (pr, threadId) => run(ops.unresolveReviewThread({ instance, pr, threadId })),
			listMergeGroupPullRequests: (repo, group) => run(ops.listMergeGroupPullRequests({ instance, repo, group })),
			addLabel: (pr, label) => run(ops.addLabel({ instance, pr, label })),
			removeLabel: (pr, label) => run(ops.removeLabel({ instance, pr, label })),
			addReaction: (repo, commentId, reaction) => run(ops.addReaction({ instance, repo, commentId, reaction })),
		} satisfies ForgeApi;
	});

// The Approvals evaluator: from a Policy and the facts of one pull request, the Approvals Check result. The strictest
// Verdict of the applicable Rules wins (`blocks` over `comments` over `approves`), and every Seat of every applicable
// Rule must be filled. Check titles come from the fixed list in this file; they are a public contract.
import { type CheckConclusion, type CheckRun, type CheckStatus, shortSha } from "../forge/forge.ts";
import type { DiffFile } from "../forge/diff.ts";
import {
	type CallInputs,
	type ClassifierName,
	classifierReads,
	type ClassifierValue,
	callText,
	type ConditionFacts,
	type CountFact,
	DIFF,
	evaluateCondition,
	REPO_CLASSIFIER_PREFIX,
	type ReviewFinding,
	type Truth,
} from "./conditions.ts";
import { compilePaths } from "./paths.ts";
import {
	ANY_PERSON,
	OPEN_SHIP_ACTIONS,
	type OpenShipAction,
	type PeopleEntry,
	type PeopleList,
	folderDepth,
	inFolder,
	type PlacedPolicy,
	policyFolder,
	maxAgeText,
	overrideReuse,
	type PolicyMode,
	type Reuse,
	reuseCondition,
	ruleConditions,
	type Rule,
	type SeatGroup,
	type Verdict,
} from "./policy.ts";

export interface Person {
	readonly login: string;
	readonly isBot: boolean;
	/** When the person approved, in epoch milliseconds. No time (the opener's own Seat): it never gets too old. */
	readonly approvedAt?: number;
}

/** What Open Ship knows about a pull request when it evaluates the Policy. */
export interface PullRequestFacts {
	readonly files: readonly DiffFile[];
	readonly opener: Person;
	/** Lower-case logins of every commit author and the opener. */
	readonly authors: ReadonlySet<string>;
	/** Everyone whose approval counts on the head commit. The opener is one of them when a person with write access opened it. */
	readonly approvers: readonly Person[];
	/** People with write access whose latest review requests changes. */
	readonly changesRequestedBy: readonly string[];
	/** The base branch of the pull request. */
	readonly baseRef: string;
	/** How many commits the pull request has. Past `MAX_AUTHOR_COMMITS`, `authors` may miss some authors. */
	readonly commits: number;
	/** People with write access who approved the head commit, without the authors and bots: `pr/approved_by`. */
	readonly approvedBy: readonly Person[];
	/** A Classifier result for the head commit. The caller asks each Classifier call once per evaluation. */
	classifier(name: ClassifierName, inputs?: CallInputs): Promise<ClassifierValue>;
	/** Why a Classifier call (as `callText` writes it) has no result, when its run says why. The summary shows it. */
	reason?(call: string): string | undefined;
	/** Lower-case logins of a team's members. The caller reads each team once per evaluation. */
	members(org: string, team: string): Promise<ReadonlySet<string>>;
	/** What held on the earlier head commit, for `reuse`. None on the first head commit that Approvals evaluates. */
	readonly earlier?: EarlierHead;
	/** The time of the evaluation, in epoch milliseconds, that `max_age` counts against. No time: nothing gets too old. */
	readonly now?: number;
}

/** The earlier head commit of a pull request: what a Rule's `reuse` can keep after a push. */
export interface EarlierHead {
	readonly sha: string;
	/** Approvals that counted on the earlier head commit, still stand, and are not approvals of the head commit. */
	readonly approvers: readonly Person[];
	/** The answer that a condition read on the earlier head commit; `undefined` when it has none to keep. */
	classifier(name: ClassifierName, inputs?: CallInputs): ClassifierValue | undefined;
}

/** What a push kept from the earlier head commit. */
export interface Kept {
	/** The earlier head commit. */
	readonly sha: string;
	/** Approvals were kept for no applicable Rule, for some, or for all of them. */
	readonly seats: "none" | "some" | "all";
	/** A Rule's `reuse` condition for Seats waits on a Classifier: what the push keeps is not known yet. */
	readonly waiting: boolean;
	/** Each Classifier answer that a Rule kept. */
	readonly classifiers: ReadonlyMap<ClassifierName, ClassifierValue>;
}

export interface CheckResult {
	readonly status: CheckStatus;
	readonly conclusion: CheckConclusion | undefined;
	readonly title: string;
	readonly summary: string;
	/** Open Ship posts an approving review on the head commit. */
	readonly approve: boolean;
	/** Each Classifier call that a condition read, as `callText` writes it, with its result. */
	readonly classifiers: ReadonlyMap<ClassifierName, ClassifierValue>;
	/** Each advisory Classifier of a Rule whose paths matched, with its result. It decides nothing. */
	readonly advisory: ReadonlyMap<ClassifierName, ClassifierValue>;
	/** What `reuse` kept from the earlier head commit; none when nothing was evaluated before. */
	readonly kept?: Kept;
	/** When the next approval or Classifier answer that counts gets older than `max_age`: evaluate again then. */
	readonly expiresAt?: number;
	/** While the Check waits on people: the Seats that no one fills yet. */
	readonly openSeats?: number;
}

/** A pull request with this many changed files or more is not evaluated. */
export const MAX_CHANGED_FILES = 2000;
/** The Forge lists the authors of this many commits at most (GitHub stops at 250). */
export const MAX_AUTHOR_COMMITS = 250;

/** Check titles. Keep them stable once released: people and tools read them. */
export const TITLES = {
	waiting: (who: string, filled: number, needed: number) => `Waiting on human review from ${who} (${filled}/${needed})`,
	changesRequested: (login: string) => `Changes requested by @${login}`,
	held: () => "Held by a policy rule",
	noRuleApplies: (path: string) => `No rule applies to ${path}`,
	nothingCovered: () => "Nothing to check: no rule covers a changed file",
	passedWithoutApproval: () => "Passed with no approval from Open Ship",
	approved: () => "Passed and approved by Open Ship",
	breaksPolicy: () => "This change breaks a policy file",
	unusablePolicy: () => "The policy file on the default branch cannot be used",
	observe: (title: string) => `(observe mode) ${title}`,
	waitingOnClassifier: (name: string) => `Waiting on ${name}`,
	waitingOnVouch: () => "Waiting on a maintainer to vouch for this commit",
	classifierNoResult: () => "A classifier had no result",
	didNotFinish: (error: string) => `Approvals did not finish: ${error}`,
	tooLarge: () => "Change too large to evaluate",
	tooManyCommits: () => "Too many commits to tell who wrote it",
	withheld: () => "Withheld: another open pull request has the same head commit",
	older: () => "Results are older than the policy allows",
	stamped: () => "Stamped for merge queue",
	notStamped: (numbers: readonly number[]) => `Not stamped: the Approvals Check of ${pullRequestList(numbers)} does not pass`,
	noQueuedPullRequest: () => "Not stamped: no pull request found in this merge group",
	approvalStands: () => "Open Ship's approval still stands; dismiss it",
	policyChanged: () => "Policy changed: not evaluated yet",
	noPolicy: () => "No Policy",
} as const;

/** `#1, #2 and #3`; past five numbers, `#1, #2, #3, #4, #5 and 3 more`. */
function pullRequestList(numbers: readonly number[]): string {
	const shown = numbers.slice(0, 5).map((n) => `#${n}`);
	const more = numbers.length - shown.length;
	if (more > 0) return `${shown.join(", ")} and ${more} more`;
	return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

/**
 * A pull request in a merge group, with the Approvals Check on its head commit (`undefined` when it has none) and the
 * mode of that Check.
 */
export interface QueuedPullRequest {
	readonly number: number;
	readonly headSha: string;
	readonly check: CheckRun | undefined;
	readonly mode: PolicyMode;
}

/**
 * The Merge queue stamp of a merge group: success when the Approvals Check of each pull request in Enforce mode
 * passed, failure otherwise. A pull request whose Check is in Observe mode does not count. When no pull request is in
 * Enforce mode, the stamp is neutral, as each Approvals Check is. `rootMode`: the mode of the root Policy, for a merge
 * group with no pull request.
 */
export function mergeQueueStampResult(rootMode: PolicyMode, pulls: readonly QueuedPullRequest[]): CheckResult {
	const lines = pulls
		.map((p) => `- #${p.number} at ${shortSha(p.headSha)}: ${p.check?.output?.title ?? "no Approvals Check"}${p.mode === "observe" && pulls.some((q) => q.mode === "enforce") ? " (Observe mode: does not count)" : ""}`)
		.join("\n");
	const enforced = pulls.filter((p) => p.mode === "enforce");
	const mode: PolicyMode = enforced.length > 0 || (pulls.length === 0 && rootMode === "enforce") ? "enforce" : "observe";
	const result = (conclusion: CheckConclusion, title: string, summary: string) => completedResult(conclusion, title, summary);
	if (mode === "observe") {
		return result(
			"neutral",
			TITLES.observe(TITLES.stamped()),
			`Observe mode: this Check never blocks the merge queue. The Approvals Checks of the pull requests in this merge group:\n\n${lines}`,
		);
	}
	if (pulls.length === 0) {
		return result(
			"failure",
			TITLES.noQueuedPullRequest(),
			"Open Ship found no pull request in this merge group, so it cannot read their Approvals Checks.",
		);
	}
	const failing = enforced.filter((p) => p.check?.status !== "completed" || p.check.conclusion !== "success");
	if (failing.length === 0) {
		return result("success", TITLES.stamped(), `The Approvals Check of each pull request in Enforce mode in this merge group passes:\n\n${lines}`);
	}
	return result(
		"failure",
		TITLES.notStamped(failing.map((p) => p.number)),
		`The merge queue merges this group only when the Approvals Check of each pull request in it passes:\n\n${lines}`,
	);
}

/** Files that a pull request cannot change without a person, whatever the Policy says. */
export function isProtected(file: DiffFile): boolean {
	const special = (path: string) => {
		const name = path.slice(path.lastIndexOf("/") + 1);
		return (
			policyFolder(path) !== undefined ||
			path.startsWith(".open-ship/classifiers/") ||
			path === ".open-ship/steward.md" ||
			name === "REVIEW.md" ||
			name === "CODEOWNERS" ||
			name === ".gitattributes" ||
			name === ".gitmodules"
		);
	};
	const linkOrSubmodule = (mode: string | undefined) => mode === "120000" || mode === "160000";
	return special(file.path) || special(file.oldPath) || linkOrSubmodule(file.mode) || linkOrSubmodule(file.oldMode);
}

/** The Seat that protected files add: one person with write access who did not write the change. */
const PROTECTED_SEAT: SeatGroup = {
	count: 1,
	from: [
		{ kind: "humans", exclude: false },
		{ kind: "pr/authors", exclude: true },
	],
};

type Requirement = {
	readonly purpose: string;
	/** The Nested Policy that the Rule comes from; none for the root Policy. */
	readonly policy?: string;
	readonly openShip: OpenShipAction;
	readonly seats: readonly SeatGroup[];
	readonly files: readonly string[];
	/** Whose approvals fill the Seats: the approvers of the head commit, and the kept ones when `reuse` keeps Seats. */
	readonly approvers: readonly Person[];
	readonly keepsSeats: boolean;
};

/**
 * The mode of the Approvals Check: `enforce` when a Policy in Enforce mode holds a changed file, `observe` otherwise.
 * The root Policy holds every file, and a Nested Policy the files in its folder.
 */
export function policiesMode(policies: readonly PlacedPolicy[], files: readonly DiffFile[]): PolicyMode {
	const holds = (p: PlacedPolicy) => files.some((f) => inFolder(p.folder, f.path) !== undefined || inFolder(p.folder, f.oldPath) !== undefined);
	return policies.some((p) => p.policy.mode === "enforce" && holds(p)) ? "enforce" : "observe";
}

/**
 * Evaluate the Policies of a Repo: the root Policy and the Nested Policies. For each changed file, the nearest Policy
 * with a Rule that applies decides, and a Rule of a Policy above it counts only with `nested: inherit`. In Enforce
 * mode a Policy in Observe mode counts nowhere. With a `max_age` in the Verdicts that apply (the shortest wins), approvals and Classifier answers
 * older than it stop counting. When that changes the result, the Check fails with the title "Results are older than the
 * policy allows". `expiresAt` tells when the next result that counts gets too old.
 */
export async function evaluatePolicy(policies: readonly PlacedPolicy[], facts: PullRequestFacts): Promise<CheckResult> {
	const mode = policiesMode(policies, facts.files);
	const fresh = await decide(policies, mode, facts);
	if (fresh.maxAge === undefined || facts.now === undefined) return inMode(mode, fresh.outcome);
	const maxAge = fresh.maxAge;
	const cutoff = facts.now - maxAge;
	const counts = (at: number | undefined) => at === undefined || at > cutoff;
	const approvers = facts.approvers.filter((a) => counts(a.approvedAt));
	const counted = (value: ClassifierValue): ClassifierValue => (typeof value === "object" && !counts(value.answeredAt) ? "expired" : value);
	// Approvals and Classifier answers that `reuse` keeps from the earlier head commit get old the same way.
	const earlier: EarlierHead | undefined = facts.earlier && {
		sha: facts.earlier.sha,
		approvers: facts.earlier.approvers.filter((a) => counts(a.approvedAt)),
		classifier: (name, inputs) => {
			const value = facts.earlier!.classifier(name, inputs);
			return value === undefined ? undefined : counted(value);
		},
	};
	const aged = await decide(policies, mode, {
		...facts,
		approvers,
		approvedBy: facts.approvedBy.filter((a) => counts(a.approvedAt)),
		classifier: async (name, inputs) => counted(await facts.classifier(name, inputs)),
		...(earlier && { earlier }),
	});
	const answers = [...aged.outcome.classifiers.values(), ...aged.outcome.advisory.values(), ...(aged.outcome.kept?.classifiers.values() ?? [])];
	const times = [
		...approvers.map((a) => a.approvedAt),
		...(earlier?.approvers.map((a) => a.approvedAt) ?? []),
		...answers.map((v) => (typeof v === "object" ? v.answeredAt : undefined)),
	]
		.filter((at) => at !== undefined)
		.map((at) => at + maxAge);
	const expiresAt = times.length > 0 ? Math.min(...times) : undefined;
	let outcome = aged.outcome;
	const same = outcome.status === fresh.outcome.status && outcome.conclusion === fresh.outcome.conclusion && outcome.title === fresh.outcome.title;
	if (!same) {
		const old = [
			...facts.approvers.filter((a) => !counts(a.approvedAt)).map((a) => `the approval of @${a.login}`),
			...(facts.earlier?.approvers ?? []).filter((a) => !counts(a.approvedAt)).map((a) => `the approval of @${a.login}`),
			...[...outcome.classifiers, ...(outcome.kept?.classifiers ?? [])].filter(([, v]) => v === "expired").map(([name]) => `the answer of \`${name}\``),
		];
		outcome = {
			...outcome,
			status: "completed",
			conclusion: "failure",
			title: TITLES.older(),
			approve: false,
			summary: `These results are older than the \`max_age\` of the Policy (${maxAgeText(maxAge)}), so they no longer count: ${old.join(", ")}. Ask for a new approval, or comment \`@open-ship approvals rerun\` to run the Classifiers again.\n\n${outcome.summary}`,
		};
	}
	return inMode(mode, { ...outcome, ...(expiresAt !== undefined && { expiresAt }) });
}

/** The result in Enforce mode with every result counted, and the shortest `max_age` of the Verdicts that apply. */
async function decide(
	policies: readonly PlacedPolicy[],
	mode: PolicyMode,
	facts: PullRequestFacts,
): Promise<{ outcome: CheckResult; maxAge: number | undefined }> {
	const paths = (f: DiffFile) => (f.oldPath === f.path ? [f.path] : [f.path, f.oldPath]);
	// Each Classifier call that a condition reads is asked once, and its result is listed in the results comment.
	const classifiers = new Map<string, ClassifierValue>();
	const classifier = async (name: ClassifierName, inputs?: CallInputs) => {
		const call = callText(name, inputs);
		let value = classifiers.get(call);
		if (value === undefined) classifiers.set(call, (value = await facts.classifier(name, inputs)));
		return value;
	};
	const authors = [...facts.authors].map((login) => ({
		login,
		isBot: login === facts.opener.login.toLowerCase() ? facts.opener.isBot : login.endsWith("[bot]"),
	}));

	const covered = new Set<string>();
	const applicable: { rule: Rule; policy: PlacedPolicy; files: string[]; verdict: Verdict; keepsSeats: boolean }[] = [];
	let keepWaits = false;
	const earlier = facts.earlier;
	const kept = new Map<string, ClassifierValue>();
	/** The Classifier calls that a Rule waits on: a condition could not be read yet. */
	const pending = new Set<string>();
	const advisory = new Map<ClassifierName, ClassifierValue>();
	let noResult = false;
	// In Enforce mode a Policy in Observe mode counts nowhere. The deepest Policies come first: a path that a Policy
	// decides (one of its Rules applies there) counts for a Policy above it only through `nested: inherit` Rules.
	const counting = policies
		.filter((p) => mode === "observe" || p.policy.mode === "enforce")
		.sort((a, b) => folderDepth(b.folder) - folderDepth(a.folder));
	const decided = new Set<string>();
	for (const placed of counting) {
		const decides: string[] = [];
		for (const rule of placed.policy.rules) {
			const matcher = compilePaths(rule.paths);
			const counts = (p: string) => {
				const relative = inFolder(placed.folder, p);
				return relative !== undefined && matcher.matches(relative) && (rule.nested === "inherit" || !decided.has(p));
			};
			const matched = facts.files.filter((f) => paths(f).some(counts));
			if (matched.length === 0) continue;
			// Advisory Classifiers run where the Rule's paths match. Their results are shown and read by no condition.
			for (const name of rule.advisory) if (!advisory.has(name)) advisory.set(name, await facts.classifier(name));
			const verdictOfRule = rule.verdict;
			if (verdictOfRule === undefined) continue;
			for (const f of matched) covered.add(f.path);
			// A `reuse` condition reads the answers of the head commit; the Rule's own conditions can read kept ones.
			const headFacts: ConditionFacts = {
				count: (fact) => countFact(fact, facts.files, matched),
				authors,
				approvedBy: facts.approvedBy,
				opener: facts.opener,
				baseRef: facts.baseRef,
				inPeopleList: (person, list) => inPeopleList(person, list, facts),
				classifier,
				resolves: (finding, name) => resolutionCounts(rule, finding, name, conditionFacts, facts),
			};
			const waitOn = (value: Truth) => {
				if (value !== "pending") return;
				for (const [name, result] of classifiers) if (result === "pending" || result === "unvouched") pending.add(name);
			};
			/** The facts for a condition whose Classifier answers `reuse` can keep from the earlier head commit. */
			const keepingFacts = (reuse: Reuse | undefined): ConditionFacts => ({
				...headFacts,
				async classifier(name, inputs) {
					const condition = earlier && name !== DIFF ? reuseCondition(reuse, name) : undefined;
					if (condition) {
						const keep = await evaluateCondition(condition, headFacts);
						// Wait for the answer that decides the keep, so that no new run starts that it would make useless.
						if (keep === "pending") return "pending";
						const value = keep === "true" ? earlier!.classifier(name, inputs) : undefined;
						if (value !== undefined) {
							kept.set(callText(name, inputs), value);
							return value;
						}
					}
					return classifier(name, inputs);
				},
			});
			const conditionFacts = keepingFacts(rule.reuse);
			const own: Truth = rule.if ? await evaluateCondition(rule.if, conditionFacts) : "true";
			if (own === "false") continue;
			if (own === "error") noResult = true;
			waitOn(own);
			let verdict: Verdict = verdictOfRule;
			let reuse: Reuse | null | undefined = rule.reuse;
			// The first true override is chosen. An override that cannot be read yet stops the reading: the Rule's own
			// Verdict holds until its Classifier answers.
			if (own === "true") {
				for (const override of rule.overrides) {
					// The override's own `reuse` decides which answers its condition keeps.
					const value = await evaluateCondition(override.if, override.reuse === undefined ? conditionFacts : keepingFacts(overrideReuse(rule.reuse, override.reuse)));
					if (value === "false") continue;
					if (value === "true") {
						const maxAge = override.maxAge ?? verdict.maxAge;
						verdict = { openShip: override.openShip ?? verdict.openShip, seats: override.seats ?? verdict.seats, ...(maxAge !== undefined && { maxAge }) };
						reuse = overrideReuse(rule.reuse, override.reuse);
					}
					waitOn(value);
					break;
				}
			}
			// Approvals of the earlier head commit fill Seats only when the `reuse` condition is true; no answer keeps nothing.
			let keepsSeats = false;
			if (earlier && reuse?.seats) {
				const keep = await evaluateCondition(reuse.seats, headFacts);
				waitOn(keep);
				keepsSeats = keep === "true";
				if (keep === "pending") keepWaits = true;
			}
			applicable.push({ rule, policy: placed, files: matched.map((f) => f.path), verdict, keepsSeats });
			for (const f of matched) decides.push(...paths(f).filter(counts));
		}
		for (const p of decides) decided.add(p);
	}

	const applied = new Set(applicable.flatMap((r) => r.files));
	const protectedFiles = facts.files.filter(isProtected).map((f) => f.path);
	const withKept = earlier ? [...facts.approvers, ...earlier.approvers.filter((e) => !facts.approvers.some((a) => sameLogin(a, e)))] : facts.approvers;
	const requirements: Requirement[] = applicable.map(({ rule, policy, files, verdict, keepsSeats }) => ({
		purpose: rule.purpose,
		...(policy.folder !== "" && { policy: policy.path }),
		openShip: verdict.openShip,
		seats: verdict.seats,
		files,
		approvers: keepsSeats ? withKept : facts.approvers,
		keepsSeats,
	}));
	if (protectedFiles.length > 0) {
		requirements.push({
			purpose: "Protected files need a person",
			openShip: "comments",
			seats: [PROTECTED_SEAT],
			files: protectedFiles,
			approvers: facts.approvers,
			keepsSeats: false,
		});
	}
	const keeping = applicable.filter((r) => r.keepsSeats).length;
	const keptResult: Kept | undefined = earlier && {
		sha: earlier.sha,
		seats: keeping === 0 ? "none" : keeping === applicable.length ? "all" : "some",
		waiting: keepWaits,
		classifiers: kept,
	};

	const seatStates = await Promise.all(requirements.map((req) => fillSeats(req.seats, req.approvers, facts)));
	const needed = sum(seatStates.flat().map((s) => s.count));
	const filled = sum(seatStates.flat().map((s) => s.filled));
	const firstOpen = seatStates.flat().find((s) => s.filled < s.count);
	const strictest = requirements.reduce<OpenShipAction>(
		(acc, req) => (OPEN_SHIP_ACTIONS.indexOf(req.openShip) > OPEN_SHIP_ACTIONS.indexOf(acc) ? req.openShip : acc),
		"approves",
	);
	const uncovered = facts.files.map((f) => f.path).filter((p) => !covered.has(p) && !protectedFiles.includes(p));
	const coveredNotApplied = [...covered].filter((p) => !applied.has(p));

	const summary = summaryText(mode, requirements, seatStates, uncovered, classifiers, advisory, (name) => facts.reason?.(name), keptResult);
	const result = (status: CheckStatus, conclusion: CheckConclusion | undefined, title: string, approve = false): CheckResult => ({
		status,
		conclusion,
		title,
		summary,
		approve,
		classifiers,
		advisory,
		...(keptResult && { kept: keptResult }),
	});
	let outcome: CheckResult;
	const changes = facts.changesRequestedBy[0];
	const waitingOn = [...pending][0];
	// Past the commits whose authors the Forge lists, `!pr/authors` could let an author fill a Seat.
	const readsAuthors = requirements.some((req) => req.seats.some((s) => s.from.some((e) => e.exclude && e.kind === "pr/authors")));
	if (readsAuthors && facts.commits > MAX_AUTHOR_COMMITS) {
		outcome = {
			...result("completed", "failure", TITLES.tooManyCommits()),
			summary: `This pull request has ${facts.commits} commits. The Forge lists the authors of at most ${MAX_AUTHOR_COMMITS} commits, and a Seat that applies excludes the authors (\`!pr/authors\`), so Open Ship cannot tell who wrote the change. Split it into smaller pull requests.\n\n${summary}`,
		};
	} else if (changes !== undefined) outcome = result("completed", "failure", TITLES.changesRequested(changes));
	else if (strictest === "blocks") outcome = result("completed", "failure", TITLES.held());
	else if (coveredNotApplied.length > 0) outcome = result("completed", "failure", TITLES.noRuleApplies(coveredNotApplied[0]!));
	else if (noResult) outcome = result("completed", "failure", TITLES.classifierNoResult());
	else if (requirements.length === 0) outcome = result("completed", "success", TITLES.nothingCovered());
	// While a Classifier runs, the Check never passes and Open Ship never approves: a late result can ask for more.
	else if (waitingOn !== undefined) {
		const title = classifiers.get(waitingOn) === "unvouched" ? TITLES.waitingOnVouch() : TITLES.waitingOnClassifier(waitingOn);
		outcome = result("in_progress", undefined, title);
	}
	else if (firstOpen) {
		outcome = { ...result("in_progress", undefined, TITLES.waiting(describePeople(firstOpen.from), filled, needed)), openSeats: needed - filled };
	}
	else if (strictest === "approves" && uncovered.length === 0) outcome = result("completed", "success", TITLES.approved(), true);
	else outcome = result("completed", "success", TITLES.passedWithoutApproval());
	const ages = applicable.map((a) => a.verdict.maxAge).filter((age) => age !== undefined);
	return { outcome, maxAge: ages.length > 0 ? Math.min(...ages) : undefined };
}

/**
 * The custom Classifier calls (`repo/<name>`, with their inputs) of the Rules whose paths match a changed file, in each
 * Policy with `run: parallel`: in their conditions and as advisory. `run: parallel` starts them all at once. With an
 * earlier head commit (`earlier`), a Classifier whose answer the Rule's `reuse` can keep is left out: it is asked
 * only when the keep is decided.
 */
export function matchedClassifiers(policies: readonly PlacedPolicy[], files: readonly DiffFile[], earlier = false): ClassifierCall[] {
	const calls = new Map<string, ClassifierCall>();
	const add = (name: ClassifierName, inputs?: CallInputs) => calls.set(callText(name, inputs), { name, ...(inputs && { inputs }) });
	for (const { rule, policy } of matchingRules(policies, files)) {
		if (policy.policy.run !== "parallel") continue;
		for (const [path, condition] of ruleConditions(rule, "")) {
			// The condition of an override keeps answers under the override's own `reuse`.
			const override = /^\.override\[(\d+)\]\.if$/.exec(path);
			const reuse = override ? overrideReuse(rule.reuse, rule.overrides[Number(override[1])]!.reuse) : rule.reuse;
			for (const read of classifierReads(condition)) {
				if (!read.name.startsWith(REPO_CLASSIFIER_PREFIX)) continue;
				if (earlier && reuseCondition(reuse, read.name)) continue;
				add(read.name, "inputs" in read ? read.inputs : undefined);
			}
		}
		for (const name of rule.advisory) if (!(earlier && reuseCondition(rule.reuse, name))) add(name);
	}
	return [...calls.values()];
}

/**
 * The Rules whose paths match a changed file, each with its Policy, in the Policies that count: in an Enforce mode
 * Check, the Policies in Enforce mode. A Nested Policy matches only the files in its folder, by their paths relative to
 * it.
 */
export function matchingRules(policies: readonly PlacedPolicy[], files: readonly DiffFile[]): { rule: Rule; policy: PlacedPolicy }[] {
	const mode = policiesMode(policies, files);
	const matching: { rule: Rule; policy: PlacedPolicy }[] = [];
	for (const policy of policies) {
		if (mode === "enforce" && policy.policy.mode !== "enforce") continue;
		for (const rule of policy.policy.rules) {
			const matcher = compilePaths(rule.paths);
			const matches = (p: string) => {
				const relative = inFolder(policy.folder, p);
				return relative !== undefined && matcher.matches(relative);
			};
			if (files.some((f) => matches(f.path) || matches(f.oldPath))) matching.push({ rule, policy });
		}
	}
	return matching;
}

/** A Classifier call: the Classifier name and the inputs that the call gives. */
export interface ClassifierCall {
	readonly name: ClassifierName;
	readonly inputs?: CallInputs;
}

/**
 * Whether a Finding resolution counts for a Rule: one of the people who resolved the Finding is in the People list that
 * the Rule's `findings.resolution` gives for it. A Rule with no `findings.resolution` lets nobody resolve.
 */
async function resolutionCounts(
	rule: Rule,
	finding: ReviewFinding,
	classifier: ClassifierName,
	conditionFacts: ConditionFacts,
	facts: PullRequestFacts,
): Promise<boolean> {
	const resolution = rule.findings?.resolution;
	if (!resolution) return false;
	let from: PeopleList | undefined;
	if (resolution.kind === "people") from = resolution.from;
	else if (resolution.kind === "by-classifier") from = resolution.from[classifier];
	else {
		for (const set of resolution.sets) {
			if (set.if === undefined || (await evaluateCondition(set.if, { ...conditionFacts, finding })) === "true") {
				from = set.from;
				break;
			}
		}
	}
	if (!from) return false;
	for (const login of finding.resolvedBy) if (await inPeopleList({ login, isBot: false }, from, facts)) return true;
	return false;
}

/** A count fact: of the whole pull request (`pr/`) or of the files that the Rule's paths match (`rule/`). */
function countFact(fact: CountFact, all: readonly DiffFile[], rule: readonly DiffFile[]): number {
	const files = fact.startsWith("rule/") ? rule : all;
	// A renamed file counts as added at its new path and as removed at its old one.
	if (fact.endsWith("files_changed")) return files.length;
	if (fact.endsWith("files_added")) return files.filter((f) => f.status === "added" || f.status === "renamed").length;
	if (fact.endsWith("files_removed")) return files.filter((f) => f.status === "removed" || f.status === "renamed").length;
	return sum(files.map((f) => f.additions + f.deletions));
}

/** The result for a pull request whose own change to a policy file is not valid. */
export function breaksPolicyResult(mode: PolicyMode, errors: readonly string[]): CheckResult {
	const summary = ["This pull request changes policy files, and the new files have errors:", "", ...errors.map((e) => `- ${e}`)].join("\n");
	return inMode(mode, completedResult("failure", TITLES.breaksPolicy(), summary));
}

/** The result for a pull request with `MAX_CHANGED_FILES` changed files or more: the Policy is not evaluated. */
export function tooLargeResult(mode: PolicyMode, changedFiles: number): CheckResult {
	const summary = `This pull request changes ${changedFiles.toLocaleString("en-US")} files. Open Ship evaluates the Policy only for a pull request with fewer than ${MAX_CHANGED_FILES.toLocaleString("en-US")} changed files. Split it into smaller pull requests.`;
	return inMode(mode, completedResult("failure", TITLES.tooLarge(), summary));
}

/**
 * The result when other open pull requests have the same head commit: one approval would cover them all. The Check is
 * neutral in both modes, and Open Ship does not approve.
 */
export function withheldResult(others: readonly number[], headSha: string): CheckResult {
	const list = others.map((n) => `#${n}`).join(", ");
	const summary = `Open pull request ${list} has the same head commit, ${shortSha(headSha)}. An approval of one commit would cover each of these pull requests, so Open Ship does not evaluate the Policy and does not approve. Open Ship evaluates again when only one open pull request has this head commit.`;
	return completedResult("neutral", TITLES.withheld(), summary);
}

/** The result when the Policy on the default branch, at `path`, is not valid. */
export function unusablePolicyResult(mode: PolicyMode, path: string, errors: readonly string[]): CheckResult {
	const summary = [`\`${path}\` on the default branch has errors, so Open Ship cannot evaluate it:`, "", ...errors.map((e) => `- ${e}`)].join("\n");
	return inMode(mode, completedResult("failure", TITLES.unusablePolicy(), summary));
}

/** The Check of an open pull request after a push to the default branch changed the Policy, before its evaluation. */
export function policyChangedResult(branch: string): CheckResult {
	const summary = `A push to \`${branch}\` changed the Policy or a Classifier definition. Open Ship evaluates this pull request again with the new Policy. Until then, this Check waits.`;
	return { status: "in_progress", conclusion: undefined, title: TITLES.policyChanged(), summary, approve: false, classifiers: new Map(), advisory: new Map() };
}

/** The Check that an earlier Policy wrote, after a push to the default branch removed the Policy. */
export function noPolicyResult(branch: string): CheckResult {
	return completedResult("neutral", TITLES.noPolicy(), `The default branch \`${branch}\` has no Policy now, so Open Ship does not evaluate this pull request.`);
}

/** The result when an error ended the evaluation: the Check fails, so that nothing passes without the Policy. */
export function unfinishedResult(mode: PolicyMode, error: string): CheckResult {
	const summary = `Open Ship could not finish the evaluation of the Policy: ${error}\n\nPush a commit, or comment \`@open-ship approvals rerun\`, to evaluate it again.`;
	return inMode(mode, completedResult("failure", TITLES.didNotFinish(error), summary));
}

/** An approving review of Open Ship that GitHub refused to dismiss. */
export interface RefusedDismissal {
	readonly reviewId: number;
	/** The commit that the review approved. */
	readonly commitId: string;
	/** Why GitHub refused, as `errorText` writes it. */
	readonly error: string;
}

/**
 * The result when GitHub refused to dismiss an approval of Open Ship that no longer holds. The Check waits, so the stale
 * approval cannot pass a merge, until a person dismisses the review or a later evaluation dismisses it. `policy` is the
 * result of the Policy, which the summary shows.
 */
export function approvalStandsResult(refused: readonly RefusedDismissal[], policy: CheckResult): CheckResult {
	const reviews = refused.map((r) => `- Open Ship's approving review ${r.reviewId}, on commit ${shortSha(r.commitId)}: ${r.error}`);
	const summary = [
		"GitHub refused to dismiss an approval of Open Ship that no longer holds:",
		"",
		...reviews,
		"",
		"While that approval stands, it can count toward a merge that the Policy does not allow. Dismiss the review on the pull request. Open Ship then evaluates the Policy again. Each evaluation also tries the dismissal again.",
		"",
		`The result of the Policy: ${policy.title}`,
		"",
		policy.summary,
	].join("\n");
	return {
		status: "in_progress",
		conclusion: undefined,
		title: TITLES.approvalStands(),
		summary,
		approve: false,
		classifiers: policy.classifiers,
		advisory: policy.advisory,
		...(policy.kept && { kept: policy.kept }),
		...(policy.expiresAt !== undefined && { expiresAt: policy.expiresAt }),
	};
}

/** In Observe mode the Check ends neutral and Open Ship never approves. */
function inMode(mode: PolicyMode, result: CheckResult): CheckResult {
	if (mode === "enforce") return result;
	const summary = `Observe mode: this Check never blocks and Open Ship never approves. In Enforce mode the result would be: ${result.title}.\n\n${result.summary}`;
	return completedResult("neutral", TITLES.observe(result.title), summary, result);
}

/**
 * A completed result with which Open Ship never approves. The Classifier results, the kept results and `expiresAt`
 * come from `from` when it is given; otherwise there are none.
 */
function completedResult(conclusion: CheckConclusion, title: string, summary: string, from?: CheckResult): CheckResult {
	return {
		status: "completed",
		conclusion,
		title,
		summary,
		approve: false,
		classifiers: from?.classifiers ?? new Map(),
		advisory: from?.advisory ?? new Map(),
		...(from?.kept && { kept: from.kept }),
		...(from?.expiresAt !== undefined && { expiresAt: from.expiresAt }),
	};
}

function sameLogin(a: Person, b: Person): boolean {
	return a.login.toLowerCase() === b.login.toLowerCase();
}

type SeatState = { readonly count: number; readonly filled: number; readonly from: PeopleList; readonly by: readonly string[] };

/** Fill Seats with approvers so that the most Seats are filled. One approver fills at most one Seat of a Rule. */
async function fillSeats(groups: readonly SeatGroup[], approvers: readonly Person[], facts: PullRequestFacts): Promise<SeatState[]> {
	const eligible = await Promise.all(
		groups.map(async (g) => {
			const ok: number[] = [];
			// A bot fills only a Seat whose People list names bots (`bots` or `bot:<name>`); `everyone` means people here.
			const takesBots = g.from.some((e) => !e.exclude && (e.kind === "bots" || e.kind === "bot"));
			for (const [i, a] of approvers.entries()) {
				if (a.isBot && !takesBots) continue;
				if (await inPeopleList(a, g.from, facts)) ok.push(i);
			}
			return ok;
		}),
	);
	const seats = groups.flatMap((g, gi) => Array.from({ length: g.count }, () => gi));
	const owner = new Map<number, number>();
	const tryFill = (seat: number, seen: Set<number>): boolean => {
		for (const a of eligible[seats[seat]!]!) {
			if (seen.has(a)) continue;
			seen.add(a);
			const holder = owner.get(a);
			if (holder === undefined || tryFill(holder, seen)) {
				owner.set(a, seat);
				return true;
			}
		}
		return false;
	};
	seats.forEach((_, seat) => tryFill(seat, new Set()));
	const byGroup = groups.map(() => [] as string[]);
	for (const [a, seat] of owner) byGroup[seats[seat]!]!.push(approvers[a]!.login);
	return groups.map((g, gi) => ({ count: g.count, filled: byGroup[gi]!.length, from: g.from, by: byGroup[gi]! }));
}

async function inPeopleList(person: Person, list: PeopleList, facts: PullRequestFacts): Promise<boolean> {
	const positives = list.filter((e) => !e.exclude);
	const included = positives.length === 0 ? ANY_PERSON : positives;
	let inside = false;
	for (const entry of included) if (await matchesEntry(person, entry, facts)) inside = true;
	if (!inside) return false;
	for (const entry of list.filter((e) => e.exclude)) if (await matchesEntry(person, entry, facts)) return false;
	return true;
}

async function matchesEntry(person: Person, entry: PeopleEntry, facts: PullRequestFacts): Promise<boolean> {
	const login = person.login.toLowerCase();
	switch (entry.kind) {
		case "everyone":
			return true;
		case "nobody":
			return false;
		case "humans":
			return !person.isBot;
		case "bots":
			return person.isBot;
		case "login":
			return login === entry.login;
		case "bot":
			return person.isBot && (login === entry.name || login === `${entry.name}[bot]`);
		case "team":
			return !person.isBot && (await facts.members(entry.org, entry.team)).has(login);
		case "pr/authors":
			return facts.authors.has(login);
		case "pr/opened_by":
			return login === facts.opener.login.toLowerCase();
	}
}

/** A People list in a few words, for a Check title. */
export function describePeople(list: PeopleList): string {
	const positives = list.filter((e) => !e.exclude);
	const names = (positives.length === 0 ? ANY_PERSON : positives).map((e) => {
		switch (e.kind) {
			case "humans":
				return "any person";
			case "everyone":
				return "anyone";
			case "nobody":
				return "nobody";
			case "bots":
				return "any bot";
			case "login":
				return `@${e.login}`;
			case "bot":
				return `bot:${e.name}`;
			case "team":
				return `@${e.org}/${e.team}`;
			case "pr/authors":
				return "a pull request author";
			case "pr/opened_by":
				return "the person who opened the pull request";
		}
	});
	const excludes = list.filter((e) => e.exclude);
	let text = names.join(" or ");
	if (excludes.some((e) => e.kind === "pr/authors")) text += " who is not an author";
	else if (excludes.length > 0) text += " (with exceptions)";
	return text;
}

function summaryText(
	mode: PolicyMode,
	requirements: readonly Requirement[],
	seats: readonly SeatState[][],
	uncovered: readonly string[],
	classifiers: ReadonlyMap<ClassifierName, ClassifierValue>,
	advisory: ReadonlyMap<ClassifierName, ClassifierValue>,
	reason: (name: ClassifierName) => string | undefined,
	kept: Kept | undefined,
): string {
	const lines = [`Policy mode: ${mode}.`, ""];
	const line = (name: ClassifierName, value: ClassifierValue) => {
		const why = value === "error" || value === "incomplete" ? reason(name) : undefined;
		return `- \`${name}\`: ${classifierText(value)}${why === undefined ? "" : `: ${why}`}`;
	};
	requirements.forEach((req, i) => {
		const states = seats[i]!;
		const filled = sum(states.map((s) => s.filled));
		const needed = sum(states.map((s) => s.count));
		const by = states.flatMap((s) => s.by);
		const keeps = req.keepsSeats && kept ? `; approvals of ${shortSha(kept.sha)} kept` : "";
		lines.push(
			`- **${req.purpose}**${req.policy ? ` (\`${req.policy}\`)` : ""}: Open Ship ${req.openShip}; Seats ${filled}/${needed}${by.length ? ` (filled by ${by.map((b) => `@${b}`).join(", ")})` : ""}${keeps}; files: ${req.files.map((f) => `\`${f}\``).join(", ")}`,
		);
	});
	const keptAnswers = [...(kept?.classifiers ?? [])].filter(([name]) => !classifiers.has(name));
	if (classifiers.size > 0 || keptAnswers.length > 0) {
		lines.push(
			"",
			"Classifiers:",
			...[...classifiers].map(([name, value]) => line(name, value)),
			...keptAnswers.map(([name, value]) => `${line(name, value)} (kept from ${shortSha(kept!.sha)})`),
		);
	}
	if (advisory.size > 0) {
		lines.push(
			"",
			"Advisory Classifiers (shown only; they change no Verdict):",
			...[...advisory].map(([name, value]) => line(name, value)),
		);
	}
	if (uncovered.length > 0) {
		lines.push("", `No Rule covers these files, so they ask nobody and Open Ship does not approve them: ${uncovered.map((f) => `\`${f}\``).join(", ")}`);
	}
	return lines.join("\n");
}

const CLASSIFIER_TEXT: Readonly<Record<Extract<ClassifierValue, string>, string>> = {
	pass: "pass",
	fail: "fail",
	pending: "running",
	error: "no result (error)",
	incomplete: "no result (incomplete)",
	unvouched: "not counted: a fork pull request's answers count only after a maintainer vouches for the commit",
	expired: "not counted: the answer is older than the max_age of the Policy",
};

/** A Classifier result in a few words, for the Check summary and the results comment. */
export function classifierText(value: ClassifierValue): string {
	if (typeof value === "string") return CLASSIFIER_TEXT[value];
	if ("findings" in value) {
		// The answer before Finding resolution; each Rule then counts the resolutions that its findings.resolution allows.
		const answer = value.findings.some((f) => f.severity === "important") ? "fail" : "pass";
		const resolved = value.findings.filter((f) => f.resolvedBy.length > 0);
		if (resolved.length === 0) return answer;
		const list = resolved.map((f) => `\`${f.id}\` by ${f.resolvedBy.map((l) => `@${l}`).join(", ")}`).join("; ");
		return `${answer} (resolved with a Command: ${list}; a resolution counts where the Rule's findings.resolution names the person)`;
	}
	const outputs = Object.entries(value.outputs)
		.map(([name, answer]) => `${name} = ${answer.value}`)
		.join(", ");
	const answers = value.postedFindings === undefined ? outputs : `${outputs} · ${postedFindingsText(value.postedFindings)}`;
	return value.payerLine === undefined ? answers : `${answers} · ${value.payerLine}`;
}

/** The open Findings of a custom Classifier in a few words, such as "open Findings: 1 Important, 2 Nit". */
function postedFindingsText(findings: readonly ReviewFinding[]): string {
	if (findings.length === 0) return "no open Findings";
	const important = findings.filter((f) => f.severity === "important").length;
	const nit = findings.length - important;
	const parts = [...(important > 0 ? [`${important} Important`] : []), ...(nit > 0 ? [`${nit} Nit`] : [])];
	return `open Findings: ${parts.join(", ")}`;
}

function sum(values: readonly number[]): number {
	return values.reduce((a, b) => a + b, 0);
}

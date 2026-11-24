// The Approvals evaluator: from a Policy and the facts of one pull request, the Approvals Check result. The strictest
// Verdict of the applicable Rules wins (`blocks` over `comments` over `approves`), and every Seat of every applicable
// Rule must be filled. Check titles come from the fixed list in this file; they are a public contract.
import type { CheckConclusion, CheckStatus } from "../forge/forge.ts";
import type { DiffFile } from "../forge/diff.ts";
import { compilePaths } from "./paths.ts";
import {
	ANY_PERSON,
	OPEN_SHIP_ACTIONS,
	type OpenShipAction,
	type PeopleEntry,
	type PeopleList,
	type Policy,
	POLICY_PATH,
	type PolicyMode,
	type SeatGroup,
} from "./policy.ts";

export interface Person {
	readonly login: string;
	readonly isBot: boolean;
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
	/** Lower-case logins of a team's members. The caller reads each team once per evaluation. */
	members(org: string, team: string): Promise<ReadonlySet<string>>;
}

export interface CheckResult {
	readonly status: CheckStatus;
	readonly conclusion: CheckConclusion | undefined;
	readonly title: string;
	readonly summary: string;
	/** Open Ship posts an approving review on the head commit. */
	readonly approve: boolean;
}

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
} as const;

/** Files that a pull request cannot change without a person, whatever the Policy says. */
export function isProtected(file: DiffFile): boolean {
	const special = (path: string) => {
		const name = path.slice(path.lastIndexOf("/") + 1);
		return (
			path === POLICY_PATH ||
			path.startsWith(".open-ship/classifiers/") ||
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

type Requirement = { readonly purpose: string; readonly openShip: OpenShipAction; readonly seats: readonly SeatGroup[]; readonly files: readonly string[] };

export async function evaluatePolicy(policy: Policy, facts: PullRequestFacts): Promise<CheckResult> {
	const paths = (f: DiffFile) => (f.oldPath === f.path ? [f.path] : [f.path, f.oldPath]);
	const rules = policy.rules.map((rule) => {
		const matcher = compilePaths(rule.paths);
		const files = facts.files.filter((f) => paths(f).some((p) => matcher.matches(p))).map((f) => f.path);
		return { rule, files };
	});
	// A Rule applies when it matches a changed file. (Rule conditions come in a later version.)
	const applicable = rules.filter((r) => r.files.length > 0);
	const covered = new Set(rules.flatMap((r) => r.files));
	const applied = new Set(applicable.flatMap((r) => r.files));
	const protectedFiles = facts.files.filter(isProtected).map((f) => f.path);
	const requirements: Requirement[] = applicable.map(({ rule, files }) => ({
		purpose: rule.purpose,
		openShip: rule.verdict.openShip,
		seats: rule.verdict.seats,
		files,
	}));
	if (protectedFiles.length > 0) {
		requirements.push({ purpose: "Protected files need a person", openShip: "comments", seats: [PROTECTED_SEAT], files: protectedFiles });
	}

	const seatStates = await Promise.all(requirements.map((req) => fillSeats(req.seats, facts)));
	const needed = sum(seatStates.flat().map((s) => s.count));
	const filled = sum(seatStates.flat().map((s) => s.filled));
	const firstOpen = seatStates.flat().find((s) => s.filled < s.count);
	const strictest = requirements.reduce<OpenShipAction>(
		(acc, req) => (OPEN_SHIP_ACTIONS.indexOf(req.openShip) > OPEN_SHIP_ACTIONS.indexOf(acc) ? req.openShip : acc),
		"approves",
	);
	const uncovered = facts.files.map((f) => f.path).filter((p) => !covered.has(p) && !protectedFiles.includes(p));
	const coveredNotApplied = [...covered].filter((p) => !applied.has(p));

	const summary = summaryText(policy.mode, requirements, seatStates, uncovered);
	const result = (status: CheckStatus, conclusion: CheckConclusion | undefined, title: string, approve = false): CheckResult => ({
		status,
		conclusion,
		title,
		summary,
		approve,
	});
	let outcome: CheckResult;
	const changes = facts.changesRequestedBy[0];
	if (changes !== undefined) outcome = result("completed", "failure", TITLES.changesRequested(changes));
	else if (strictest === "blocks") outcome = result("completed", "failure", TITLES.held());
	else if (coveredNotApplied.length > 0) outcome = result("completed", "failure", TITLES.noRuleApplies(coveredNotApplied[0]!));
	else if (requirements.length === 0) outcome = result("completed", "success", TITLES.nothingCovered());
	else if (firstOpen) outcome = result("in_progress", undefined, TITLES.waiting(describePeople(firstOpen.from), filled, needed));
	else if (strictest === "approves" && uncovered.length === 0) outcome = result("completed", "success", TITLES.approved(), true);
	else outcome = result("completed", "success", TITLES.passedWithoutApproval());
	return inMode(policy.mode, outcome);
}

/** The result for a pull request whose own change to a policy file is not valid. */
export function breaksPolicyResult(mode: PolicyMode, errors: readonly string[]): CheckResult {
	return inMode(mode, {
		status: "completed",
		conclusion: "failure",
		title: TITLES.breaksPolicy(),
		summary: [`This pull request changes \`${POLICY_PATH}\` and the new file has errors:`, "", ...errors.map((e) => `- ${e}`)].join("\n"),
		approve: false,
	});
}

/** The result when the Policy on the default branch is not valid. */
export function unusablePolicyResult(mode: PolicyMode, errors: readonly string[]): CheckResult {
	return inMode(mode, {
		status: "completed",
		conclusion: "failure",
		title: TITLES.unusablePolicy(),
		summary: [`\`${POLICY_PATH}\` on the default branch has errors, so Open Ship cannot evaluate it:`, "", ...errors.map((e) => `- ${e}`)].join(
			"\n",
		),
		approve: false,
	});
}

/** In Observe mode the Check ends neutral and Open Ship never approves. */
function inMode(mode: PolicyMode, result: CheckResult): CheckResult {
	if (mode === "enforce") return result;
	return {
		status: "completed",
		conclusion: "neutral",
		title: TITLES.observe(result.title),
		summary: `Observe mode: this Check never blocks and Open Ship never approves. In Enforce mode the result would be: ${result.title}.\n\n${result.summary}`,
		approve: false,
	};
}

type SeatState = { readonly count: number; readonly filled: number; readonly from: PeopleList; readonly by: readonly string[] };

/** Fill Seats with approvers so that the most Seats are filled. One approver fills at most one Seat of a Rule. */
async function fillSeats(groups: readonly SeatGroup[], facts: PullRequestFacts): Promise<SeatState[]> {
	const eligible = await Promise.all(
		groups.map(async (g) => {
			const ok: number[] = [];
			for (const [i, a] of facts.approvers.entries()) if (await inPeopleList(a, g.from, facts)) ok.push(i);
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
	for (const [a, seat] of owner) byGroup[seats[seat]!]!.push(facts.approvers[a]!.login);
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

function summaryText(mode: PolicyMode, requirements: readonly Requirement[], seats: readonly SeatState[][], uncovered: readonly string[]): string {
	const lines = [`Policy mode: ${mode}.`, ""];
	requirements.forEach((req, i) => {
		const states = seats[i]!;
		const filled = sum(states.map((s) => s.filled));
		const needed = sum(states.map((s) => s.count));
		const by = states.flatMap((s) => s.by);
		lines.push(
			`- **${req.purpose}**: Open Ship ${req.openShip}; Seats ${filled}/${needed}${by.length ? ` (filled by ${by.map((b) => `@${b}`).join(", ")})` : ""}; files: ${req.files.map((f) => `\`${f}\``).join(", ")}`,
		);
	});
	if (uncovered.length > 0) {
		lines.push("", `No Rule covers these files, so they ask nobody and Open Ship does not approve them: ${uncovered.map((f) => `\`${f}\``).join(", ")}`);
	}
	return lines.join("\n");
}

function sum(values: readonly number[]): number {
	return values.reduce((a, b) => a + b, 0);
}

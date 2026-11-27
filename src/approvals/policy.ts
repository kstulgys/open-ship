// The Policy parser and validator. A Policy is `.open-ship/approvals.yml` (or `.open-ship/approvals.yaml` when that file
// does not exist), version 1. Open Ship reads the Policy only from the default branch, so a pull request cannot change
// the rules it is judged by. Unknown keys are refused.
import { parse } from "yaml";
import { CLASSIFIER_NAME, CODE_REVIEW, type Condition, classifierReads, parseCondition, REPO_CLASSIFIER_PREFIX } from "./conditions.ts";
import { patternError } from "./paths.ts";
import { oneOf } from "../shared/validation.ts";

export const POLICY_PATH = ".open-ship/approvals.yml";
/** The other name of the Policy file. Open Ship reads it only when `POLICY_PATH` does not exist. */
export const POLICY_YAML_PATH = ".open-ship/approvals.yaml";
export const POLICY_PATHS = [POLICY_PATH, POLICY_YAML_PATH] as const;

export const POLICY_MODES = ["observe", "enforce"] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];

/** What Open Ship may do for a Rule, from the least strict to the strictest. */
export const OPEN_SHIP_ACTIONS = ["approves", "comments", "blocks"] as const;
export type OpenShipAction = (typeof OPEN_SHIP_ACTIONS)[number];

/**
 * One entry of a People list. `exclude` entries (written with a leading `!`) remove people that other entries let in.
 */
export type PeopleEntry =
	| { readonly kind: "humans" | "bots" | "everyone" | "nobody" | "pr/authors" | "pr/opened_by"; readonly exclude: boolean }
	| { readonly kind: "login"; readonly login: string; readonly exclude: boolean }
	| { readonly kind: "bot"; readonly name: string; readonly exclude: boolean }
	| { readonly kind: "team"; readonly org: string; readonly team: string; readonly exclude: boolean };

export type PeopleList = readonly PeopleEntry[];

/** `count` Seats that people from `from` must fill. */
export interface SeatGroup {
	readonly count: number;
	readonly from: PeopleList;
}

export interface Verdict {
	readonly openShip: OpenShipAction;
	readonly seats: readonly SeatGroup[];
}

/** An override of a Rule: when its condition is true, each Verdict field it writes replaces the Rule's. */
export interface Override {
	readonly if: Condition;
	readonly openShip?: OpenShipAction;
	readonly seats?: readonly SeatGroup[];
}

export interface Rule {
	readonly purpose: string;
	readonly paths: readonly string[];
	/** The Rule applies only where this condition is true. No condition: it applies wherever its paths match. */
	readonly if?: Condition;
	/** No Verdict: a Rule that only runs advisory Classifiers. It asks nobody and covers no file. */
	readonly verdict: Verdict | undefined;
	/** Read from the top; the first true one is chosen. */
	readonly overrides: readonly Override[];
	/** Custom Classifiers (`repo/<name>`) that run where the Rule's paths match, and decide nothing. */
	readonly advisory: readonly string[];
	/** Who may resolve Findings with `approvals resolve` so that the resolution counts for this Rule. None: nobody. */
	readonly findings?: { readonly resolution: FindingResolution };
}

/**
 * The People whose Finding resolution counts for a Rule. `people`: one People list for every Finding (`nobody` is the
 * list that lets nobody). `by-classifier`: a People list for the Findings of each Classifier; a Classifier it does not
 * name lets nobody. `sets`: the first set whose `if` is true for the Finding gives the People list; the last set has
 * no `if`.
 */
export type FindingResolution =
	| { readonly kind: "people"; readonly from: PeopleList }
	| { readonly kind: "by-classifier"; readonly from: Readonly<Record<string, PeopleList>> }
	| { readonly kind: "sets"; readonly sets: readonly ResolutionSet[] };

export interface ResolutionSet {
	readonly if?: Condition;
	readonly from: PeopleList;
}

/** The most overrides in one Rule and in one Policy. */
export const MAX_RULE_OVERRIDES = 16;
export const MAX_POLICY_OVERRIDES = 128;
/** The most custom Classifiers that one Policy may read. */
export const MAX_POLICY_CLASSIFIERS = 16;

/**
 * The Claude Ship size limits of a Policy. Open Ship refuses a Policy past one of them, with an error that names it.
 * `locals`, `use`, Classifier runs and the Policy files of a Repo belong to features that read them when they land.
 */
export const POLICY_LIMITS = {
	/** Bytes in one Policy file: 448 KiB. */
	fileBytes: 448 * 1024,
	rules: 512,
	locals: 512,
	patternsPerRule: 256,
	listEntries: 1024,
	purposeCharacters: 1000,
	/** Seats that one `seats` value asks for, in all its sets. */
	seats: 16,
	/** `{count, from}` sets in one `seats` value. */
	seatSets: 8,
	teamsPerList: 10,
	namesPerUse: 8,
	classifierRuns: 32,
	policyFiles: 1024,
	/** Bytes in all the Policy files of a Repo: 8 MiB. */
	policyFilesBytes: 8 * 1024 * 1024,
} as const;

export interface Policy {
	readonly version: 1;
	readonly mode: PolicyMode;
	readonly rules: readonly Rule[];
}

export type PolicyResult = { readonly ok: true; readonly policy: Policy } | { readonly ok: false; readonly errors: readonly string[] };

const KEYWORDS = ["humans", "bots", "everyone", "nobody", "pr/authors", "pr/opened_by"] as const;
const LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const TEAM = /^([a-z\d][a-z\d-]*)\/([a-z\d][a-z\d_.-]*)$/i;

/** The People list that a Seat count with no `from` uses: any person. */
export const ANY_PERSON: PeopleList = [{ kind: "humans", exclude: false }];

/** Parse and validate the text of a Policy. Each error names the key it is about. */
export function parsePolicy(text: string): PolicyResult {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes > POLICY_LIMITS.fileBytes) {
		return { ok: false, errors: [`The file: is ${count(bytes)} bytes; a Policy file may be at most 448 KiB (${count(POLICY_LIMITS.fileBytes)} bytes)`] };
	}
	let raw: unknown;
	try {
		raw = parse(text);
	} catch (error) {
		return { ok: false, errors: [`The file is not valid YAML: ${(error as Error).message.split("\n")[0]}`] };
	}
	const errors: string[] = [];
	const top = mapping(errors, "", raw ?? {}, ["version", "mode", "rules"]) ?? {};
	if (top.version !== 1) errors.push("`version`: must be 1");
	const mode = oneOf(errors, "`mode`", top.mode, POLICY_MODES, "observe");
	const rules: Rule[] = [];
	if (top.rules !== undefined && !Array.isArray(top.rules)) errors.push("`rules`: must be a list");
	else if (top.rules !== undefined && top.rules.length > POLICY_LIMITS.rules) {
		errors.push(`\`rules\`: has ${top.rules.length} Rules; a Policy may have at most ${count(POLICY_LIMITS.rules)}`);
	} else (top.rules ?? []).forEach((value: unknown, index: number) => {
		const rule = parseRule(errors, `rules[${index}]`, value);
		if (rule) rules.push(rule);
	});
	const overrides = rules.reduce((n, rule) => n + rule.overrides.length, 0);
	if (overrides > MAX_POLICY_OVERRIDES) errors.push(`\`rules\`: ${overrides} overrides in all; a Policy may have at most ${MAX_POLICY_OVERRIDES}`);
	const policy: Policy = { version: 1, mode, rules };
	const classifiers = policyClassifiers(policy);
	if (classifiers.length > MAX_POLICY_CLASSIFIERS) {
		errors.push(`\`rules\`: reads ${classifiers.length} custom Classifiers; a Policy may read at most ${MAX_POLICY_CLASSIFIERS}`);
	}
	return errors.length === 0 ? { ok: true, policy } : { ok: false, errors };
}

/** Every custom Classifier (`repo/<name>`) that a Policy reads in a condition or lists as advisory, once each. */
export function policyClassifiers(policy: Policy): string[] {
	const names = new Set<string>();
	for (const rule of policy.rules) {
		const conditions = [rule.if, ...rule.overrides.map((o) => o.if)].filter((c) => c !== undefined);
		for (const read of conditions.flatMap(classifierReads)) if (read.name.startsWith(REPO_CLASSIFIER_PREFIX)) names.add(read.name);
		for (const name of rule.advisory) names.add(name);
	}
	return [...names];
}

/** The `mode` a Policy text asks for, read as well as the text allows, for a Policy that is not valid. */
export function rawPolicyMode(text: string): PolicyMode {
	try {
		const raw = parse(text) as { mode?: unknown } | null;
		return raw?.mode === "enforce" ? "enforce" : "observe";
	} catch {
		return "observe";
	}
}

function parseRule(errors: string[], path: string, value: unknown): Rule | undefined {
	const raw = mapping(errors, path, value, ["purpose", "paths", "if", "verdict", "override", "advisory", "findings"]);
	if (!raw) return undefined;
	const before = errors.length;
	if (typeof raw.purpose !== "string" || raw.purpose.trim() === "") errors.push(`\`${path}.purpose\`: must be a short text`);
	else if (raw.purpose.length > POLICY_LIMITS.purposeCharacters) {
		errors.push(`\`${path}.purpose\`: has ${raw.purpose.length} characters; a purpose may have at most ${count(POLICY_LIMITS.purposeCharacters)}`);
	}
	const paths: string[] = [];
	if (!Array.isArray(raw.paths) || raw.paths.length === 0) {
		errors.push(`\`${path}.paths\`: must be a list of path patterns`);
	} else if (raw.paths.length > POLICY_LIMITS.patternsPerRule) {
		errors.push(`\`${path}.paths\`: has ${raw.paths.length} patterns; a Rule may have at most ${count(POLICY_LIMITS.patternsPerRule)}`);
	} else {
		raw.paths.forEach((p: unknown, i: number) => {
			const problem = typeof p === "string" ? patternError(p) : "must be a text";
			if (problem) errors.push(`\`${path}.paths[${i}]\`: ${problem}`);
			else paths.push(p as string);
		});
	}
	let condition: Condition | undefined;
	if (raw.if !== undefined) condition = parseIf(errors, `${path}.if`, raw.if);
	const advisory = parseAdvisory(errors, `${path}.advisory`, raw.advisory);
	// A Rule with advisory Classifiers may leave out the Verdict: it then only runs them.
	const advisoryOnly = raw.verdict === undefined && advisory.length > 0;
	if (advisoryOnly && (raw.if !== undefined || raw.override !== undefined)) {
		errors.push(`\`${path}\`: a Rule with no verdict only runs its advisory Classifiers; it takes no if and no override`);
	}
	const verdict = advisoryOnly ? undefined : parseVerdict(errors, `${path}.verdict`, raw.verdict);
	const overrides = parseOverrides(errors, `${path}.override`, raw.override);
	const findings = raw.findings === undefined ? undefined : parseFindings(errors, `${path}.findings`, raw.findings);
	if (errors.length > before || (!verdict && !advisoryOnly)) return undefined;
	return {
		purpose: (raw.purpose as string).trim(),
		paths,
		...(condition && { if: condition }),
		verdict,
		overrides,
		advisory,
		...(findings && { findings }),
	};
}

/** The `findings` key of a Rule: `{resolution}`. */
function parseFindings(errors: string[], path: string, value: unknown): { resolution: FindingResolution } | undefined {
	const raw = mapping(errors, path, value, ["resolution"]);
	if (!raw) return undefined;
	if (raw.resolution === undefined) {
		errors.push(`\`${path}.resolution\`: is required`);
		return undefined;
	}
	const resolution = parseResolution(errors, `${path}.resolution`, raw.resolution);
	return resolution && { resolution };
}

const RESOLUTION_SHAPES =
	"must be a People list (such as [humans] or nobody), a map from Classifier names to People lists, or a list of {if, from} sets that ends with a set with no if";

function parseResolution(errors: string[], path: string, value: unknown): FindingResolution | undefined {
	const isMapping = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
	if (typeof value === "string" || (Array.isArray(value) && value.every((v) => typeof v === "string"))) {
		const from = parsePeople(errors, path, value);
		return from && { kind: "people", from };
	}
	if (Array.isArray(value) && value.length > 0 && value.every(isMapping)) {
		const sets: ResolutionSet[] = [];
		const before = errors.length;
		value.forEach((item: unknown, i: number) => {
			const at = `${path}[${i}]`;
			const raw = mapping(errors, at, item, ["if", "from"])!;
			const last = i === value.length - 1;
			if (raw.if === undefined && !last) errors.push(`\`${at}\`: only the last set may leave out if`);
			if (raw.if !== undefined && last) errors.push(`\`${at}\`: the last set has no if, so that each Finding gets a People list`);
			let condition: Condition | undefined;
			if (raw.if !== undefined) {
				const parsed = parseCondition(raw.if, { finding: true });
				if (!parsed.ok) errors.push(`\`${at}.if\`: ${parsed.error}`);
				else if (classifierReads(parsed.condition).length > 0) errors.push(`\`${at}.if\`: reads a Classifier; a resolution set reads only facts`);
				else condition = parsed.condition;
			}
			const from = parsePeople(errors, `${at}.from`, raw.from);
			if (from) sets.push({ ...(condition && { if: condition }), from });
		});
		return errors.length > before ? undefined : { kind: "sets", sets };
	}
	if (isMapping(value)) {
		const from: Record<string, PeopleList> = {};
		const before = errors.length;
		for (const [name, list] of Object.entries(value as Raw)) {
			const at = `${path}.${name}`;
			const custom = name.startsWith(REPO_CLASSIFIER_PREFIX) && CLASSIFIER_NAME.test(name.slice(REPO_CLASSIFIER_PREFIX.length));
			if (name !== CODE_REVIEW && !custom) {
				errors.push(`\`${at}\`: ${JSON.stringify(name)} is not a Classifier (write ${CODE_REVIEW} or repo/<name>)`);
				continue;
			}
			const people = parsePeople(errors, at, list);
			if (people) from[name] = people;
		}
		return errors.length > before ? undefined : { kind: "by-classifier", from };
	}
	errors.push(`\`${path}\`: ${RESOLUTION_SHAPES}`);
	return undefined;
}

/** The advisory Classifiers of a Rule: a list of `repo/<name>`. */
function parseAdvisory(errors: string[], path: string, value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		errors.push(`\`${path}\`: must be a list of custom Classifiers, such as [repo/change_risk]`);
		return [];
	}
	const names: string[] = [];
	value.forEach((item: unknown, i: number) => {
		const name = typeof item === "string" ? item.trim() : "";
		if (!name.startsWith(REPO_CLASSIFIER_PREFIX) || !CLASSIFIER_NAME.test(name.slice(REPO_CLASSIFIER_PREFIX.length))) {
			errors.push(`\`${path}[${i}]\`: ${JSON.stringify(item)} is not a custom Classifier (write repo/<name>, with no output)`);
		} else if (!names.includes(name)) names.push(name);
	});
	return names;
}

function parseIf(errors: string[], path: string, value: unknown): Condition | undefined {
	const parsed = parseCondition(value);
	if (parsed.ok) return parsed.condition;
	errors.push(`\`${path}\`: ${parsed.error}`);
	return undefined;
}

function parseOverrides(errors: string[], path: string, value: unknown): Override[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		errors.push(`\`${path}\`: must be a list of {if, verdict}`);
		return [];
	}
	if (value.length > MAX_RULE_OVERRIDES) {
		errors.push(`\`${path}\`: has ${value.length} overrides; a Rule may have at most ${MAX_RULE_OVERRIDES}`);
		return [];
	}
	const overrides: Override[] = [];
	value.forEach((item: unknown, i: number) => {
		const at = `${path}[${i}]`;
		const raw = mapping(errors, at, item, ["if", "verdict"]);
		if (!raw) return;
		if (raw.if === undefined) errors.push(`\`${at}.if\`: is required`);
		const condition = raw.if === undefined ? undefined : parseIf(errors, `${at}.if`, raw.if);
		if (raw.verdict === undefined) {
			errors.push(`\`${at}.verdict\`: is required`);
			return;
		}
		const verdict = mapping(errors, `${at}.verdict`, raw.verdict, ["open_ship", "seats"]);
		if (!verdict) return;
		if (verdict.open_ship === undefined && verdict.seats === undefined) {
			errors.push(`\`${at}.verdict\`: must write open_ship, seats or both`);
			return;
		}
		const openShip = verdict.open_ship === undefined ? undefined : oneOf(errors, `\`${at}.verdict.open_ship\``, verdict.open_ship, OPEN_SHIP_ACTIONS, "blocks");
		const seats = verdict.seats === undefined ? undefined : parseSeats(errors, `${at}.verdict.seats`, verdict.seats);
		if (condition) overrides.push({ if: condition, ...(openShip && { openShip }), ...(seats && { seats }) });
	});
	return overrides;
}

function parseVerdict(errors: string[], path: string, value: unknown): Verdict | undefined {
	if (value === undefined) {
		errors.push(`\`${path}\`: is required`);
		return undefined;
	}
	const raw = mapping(errors, path, value, ["open_ship", "seats"]);
	if (!raw) return undefined;
	if (raw.open_ship === undefined) errors.push(`\`${path}.open_ship\`: is required (one of ${OPEN_SHIP_ACTIONS.join(", ")})`);
	const openShip = oneOf(errors, `\`${path}.open_ship\``, raw.open_ship, OPEN_SHIP_ACTIONS, "blocks");
	// No Seats: nobody has to approve.
	const seats = raw.seats === undefined ? [] : parseSeats(errors, `${path}.seats`, raw.seats);
	return { openShip, seats };
}

function parseSeats(errors: string[], path: string, s: unknown): SeatGroup[] {
	const seats = readSeats(errors, path, s);
	const asked = seats.reduce((n, g) => n + g.count, 0);
	if (asked > POLICY_LIMITS.seats) {
		errors.push(`\`${path}\`: asks for ${asked} Seats; a seats value may ask for at most ${count(POLICY_LIMITS.seats)}`);
	}
	return seats;
}

function readSeats(errors: string[], path: string, s: unknown): SeatGroup[] {
	const seats: SeatGroup[] = [];
	if (Array.isArray(s) && s.length > POLICY_LIMITS.seatSets) {
		errors.push(`\`${path}\`: has ${s.length} sets; a seats value may have at most ${count(POLICY_LIMITS.seatSets)}`);
		return seats;
	}
	if (typeof s === "number") {
		if (!Number.isInteger(s) || s < 0) errors.push(`\`${path}\`: must be a whole number, 0 or more`);
		else if (s > 0) seats.push({ count: s, from: ANY_PERSON });
	} else if (Array.isArray(s)) {
		s.forEach((group: unknown, i: number) => {
			const g = mapping(errors, `${path}[${i}]`, group, ["count", "from"]);
			if (!g) return;
			const count = g.count;
			if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
				errors.push(`\`${path}[${i}].count\`: must be a whole number, 1 or more`);
			}
			const from = parsePeople(errors, `${path}[${i}].from`, g.from);
			if (from && typeof count === "number") seats.push({ count, from });
		});
	} else {
		errors.push(`\`${path}\`: must be a number or a list of {count, from}`);
	}
	return seats;
}

function parsePeople(errors: string[], path: string, value: unknown): PeopleList | undefined {
	const items = typeof value === "string" ? [value] : value;
	if (!Array.isArray(items) || items.length === 0) {
		errors.push(`\`${path}\`: must be a People list (a list such as [humans, "!pr/authors"])`);
		return undefined;
	}
	if (items.length > POLICY_LIMITS.listEntries) {
		errors.push(`\`${path}\`: has ${items.length} entries; a People list may have at most ${count(POLICY_LIMITS.listEntries)}`);
		return undefined;
	}
	const list: PeopleEntry[] = [];
	items.forEach((item: unknown, i: number) => {
		const entry = typeof item === "string" ? parsePeopleEntry(item.trim()) : undefined;
		if (!entry) {
			errors.push(
				`\`${path}[${i}]\`: ${JSON.stringify(item)} is not a People list entry (humans, bots, everyone, nobody, a login, org/team, bot:<name>, pr/authors, pr/opened_by, or one of these after !)`,
			);
		} else list.push(entry);
	});
	if (list.length !== items.length) return undefined;
	const teams = list.filter((e) => e.kind === "team").length;
	if (teams > POLICY_LIMITS.teamsPerList) {
		errors.push(`\`${path}\`: names ${teams} teams; a People list may name at most ${count(POLICY_LIMITS.teamsPerList)}`);
		return undefined;
	}
	return list;
}

/**
 * One People list entry, such as `humans`, `!pr/authors`, `acme/payments` or `bot:renovate`; `undefined` when it is not
 * one. `nobody` matches no one; a user with that login is written `@nobody`.
 */
export function parsePeopleEntry(text: string): PeopleEntry | undefined {
	const exclude = text.startsWith("!");
	const body = exclude ? text.slice(1) : text;
	if ((KEYWORDS as readonly string[]).includes(body)) return { kind: body as (typeof KEYWORDS)[number], exclude };
	if (body.startsWith("bot:")) {
		const name = body.slice(4).replace(/\[bot\]$/, "");
		return LOGIN.test(name) ? { kind: "bot", name: name.toLowerCase(), exclude } : undefined;
	}
	if (body.startsWith("pr/")) return undefined;
	const team = TEAM.exec(body);
	if (team) return { kind: "team", org: team[1]!.toLowerCase(), team: team[2]!.toLowerCase(), exclude };
	const login = body.startsWith("@") ? body.slice(1) : body;
	return LOGIN.test(login) ? { kind: "login", login: login.toLowerCase(), exclude } : undefined;
}

/** A number as people write it, such as 1,024. */
function count(n: number): string {
	return n.toLocaleString("en-US");
}

type Raw = Record<string, any>;

function mapping(errors: string[], path: string, value: unknown, keys: readonly string[]): Raw | undefined {
	const name = path === "" ? "The file" : `\`${path}\``;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		errors.push(`${name}: must be a mapping`);
		return undefined;
	}
	for (const key of Object.keys(value)) {
		if (!keys.includes(key)) {
			const full = path ? `${path}.${key}` : key;
			errors.push(`\`${full}\`: unknown key (known keys here: ${keys.join(", ")})`);
		}
	}
	return value as Raw;
}


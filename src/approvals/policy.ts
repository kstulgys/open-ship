// The Policy parser and validator. A Policy is `.open-ship/approvals.yml` (or `.open-ship/approvals.yaml` when that file
// does not exist), version 1, in the Repo root or, as a Nested Policy, in any folder. Open Ship reads the Policies only
// from the default branch, so a pull request cannot change the rules it is judged by. Unknown keys are refused.
import { parse } from "yaml";
import { CLASSIFIER_NAME, CODE_REVIEW, type Condition, classifierReads, DIFF, parseCondition, REPO_CLASSIFIER_PREFIX } from "./conditions.ts";
import { patternError } from "./paths.ts";
import { oneOf } from "../shared/validation.ts";

export const POLICY_PATH = ".open-ship/approvals.yml";
/** The other name of the Policy file. Open Ship reads it only when `POLICY_PATH` does not exist. */
export const POLICY_YAML_PATH = ".open-ship/approvals.yaml";
export const POLICY_PATHS = [POLICY_PATH, POLICY_YAML_PATH] as const;

export const POLICY_MODES = ["observe", "enforce"] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];

/**
 * Whether a Rule still counts below a Nested Policy: `overwrite` (the default), the nearer Policy decides there and
 * the Rule does not count; `inherit`, the Rule counts there too.
 */
export const NESTED_MODES = ["overwrite", "inherit"] as const;
export type NestedMode = (typeof NESTED_MODES)[number];

/** How the custom Classifiers of one evaluation run: one after another (the default), or all at the same time. */
export const RUN_MODES = ["sequential", "parallel"] as const;
export type RunMode = (typeof RUN_MODES)[number];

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
	/** Milliseconds. Approvals and Classifier answers older than this stop counting. No value: they never get too old. */
	readonly maxAge?: number;
}

/**
 * What a Rule keeps from the earlier head commit after a push, when the condition is true: `seats` keeps approvals,
 * `classifiers` keeps the answer of each Classifier it names, and `all` keeps the answer of every other Classifier.
 */
export interface Reuse {
	readonly seats?: Condition;
	readonly all?: Condition;
	readonly classifiers: Readonly<Record<string, Condition>>;
}

/** An override of a Rule: when its condition is true, each Verdict field it writes replaces the Rule's. */
export interface Override {
	readonly if: Condition;
	readonly openShip?: OpenShipAction;
	readonly seats?: readonly SeatGroup[];
	/**
	 * Replaces the Rule's `reuse` key by key (see `overrideReuse`): for the Classifier answers that the override's
	 * condition reads, and for the Seats when the override is chosen. `null`: `unset`, nothing is kept.
	 */
	readonly reuse?: Reuse | null;
	readonly maxAge?: number;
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
	/** What the Rule keeps from the earlier head commit after a push. */
	readonly reuse?: Reuse;
	/** Who may resolve Findings with `approvals resolve` so that the resolution counts for this Rule. None: nobody. */
	readonly findings?: { readonly resolution: FindingResolution };
	/** Whether the Rule counts for files that a Nested Policy below it decides. */
	readonly nested: NestedMode;
}

/** The condition that keeps a Classifier's answer under a `reuse`, if any. */
export function reuseCondition(reuse: Reuse | undefined, name: string): Condition | undefined {
	return reuse?.classifiers[name] ?? reuse?.all;
}

/**
 * The `reuse` that holds where an override's `reuse` (`over`) replaces the Rule's: key by key, so each key that the
 * override writes (`seats`, a Classifier, or a bare condition for all of them) wins, and the Rule's keeps the rest.
 * `false` and `unset` keep nothing. With no `reuse` in the override, the Rule's holds.
 */
export function overrideReuse(rule: Reuse | undefined, over: Reuse | null | undefined): Reuse | undefined {
	if (over === undefined) return rule;
	if (over === null || (!over.seats && !over.all && Object.keys(over.classifiers).length === 0)) return undefined;
	const classifiers: Record<string, Condition> = { ...rule?.classifiers };
	// A bare condition of the override is for every Classifier, so it wins over the Rule's own Classifier keys.
	if (over.all) for (const name of Object.keys(classifiers)) delete classifiers[name];
	const seats = over.seats ?? rule?.seats;
	const all = over.all ?? rule?.all;
	return { ...(seats && { seats }), ...(all && { all }), classifiers: { ...classifiers, ...over.classifiers } };
}

/** Every condition of a Rule with its key path: `if`, each override's `if`, and each `reuse` condition. */
export function ruleConditions(rule: Rule, path: string): [string, Condition][] {
	const conditions: [string, Condition][] = [];
	const reuse = (at: string, value: Reuse | null | undefined) => {
		if (!value) return;
		if (value.seats) conditions.push([value.seats === value.all ? at : `${at}.seats`, value.seats]);
		if (value.all && value.all !== value.seats) conditions.push([at, value.all]);
		for (const [name, condition] of Object.entries(value.classifiers)) conditions.push([`${at}.${name}`, condition]);
	};
	if (rule.if) conditions.push([`${path}.if`, rule.if]);
	reuse(`${path}.reuse`, rule.reuse);
	rule.overrides.forEach((o, j) => {
		conditions.push([`${path}.override[${j}].if`, o.if]);
		reuse(`${path}.override[${j}].reuse`, o.reuse);
	});
	return conditions;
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

/** The most overrides in one Rule. */
export const MAX_RULE_OVERRIDES = 16;

/**
 * The Claude Ship size limits of a Policy. Open Ship refuses a Policy past one of them, with an error that names it.
 * `policyFiles` and `policyFilesBytes` count the Policy files that hold the changed files of one pull request: the
 * root Policy and the Nested Policies (`parsePolicies`). The Classifier runs limit is checked with the Classifier
 * definitions (`classifierReadErrors`).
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
	/** Overrides in all the Rules of one Policy. */
	overrides: 128,
	/** Custom Classifiers that one Policy may read. */
	classifiers: 16,
	policyFiles: 1024,
	/** Bytes in all the Policy files of a Repo: 8 MiB. */
	policyFilesBytes: 8 * 1024 * 1024,
} as const;

export interface Policy {
	readonly version: 1;
	readonly mode: PolicyMode;
	readonly run: RunMode;
	readonly rules: readonly Rule[];
}

/**
 * The locals that a Policy can use: its own, and the locals of the Policies above it. A local of the nearer Policy wins
 * over one of the same name above it.
 */
export type PolicyLocals = ReadonlyMap<string, Readonly<Record<string, unknown>>>;

export type PolicyResult =
	| { readonly ok: true; readonly policy: Policy; readonly locals: PolicyLocals }
	| { readonly ok: false; readonly errors: readonly string[] };

const KEYWORDS = ["humans", "bots", "everyone", "nobody", "pr/authors", "pr/opened_by"] as const;
const LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const TEAM = /^([a-z\d][a-z\d-]*)\/([a-z\d][a-z\d_.-]*)$/i;

/** The People list that a Seat count with no `from` uses: any person. */
export const ANY_PERSON: PeopleList = [{ kind: "humans", exclude: false }];

/**
 * Parse and validate the text of a Policy. Each error names the key it is about. A Nested Policy gets `inherited`: the
 * locals of the Policies above it.
 */
export function parsePolicy(text: string, inherited: PolicyLocals = new Map()): PolicyResult {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes > POLICY_LIMITS.fileBytes) {
		return { ok: false, errors: [`The file: is ${count(bytes)} bytes; a Policy file may be at most ${binarySize(POLICY_LIMITS.fileBytes)} (${count(POLICY_LIMITS.fileBytes)} bytes)`] };
	}
	let raw: unknown;
	try {
		raw = parse(text);
	} catch (error) {
		return { ok: false, errors: [`The file is not valid YAML: ${(error as Error).message.split("\n")[0]}`] };
	}
	const errors: string[] = [];
	const top = mapping(errors, "", raw ?? {}, ["version", "mode", "nested", "run", "locals", "rules"]) ?? {};
	if (top.version !== 1) errors.push("`version`: must be 1");
	const mode = oneOf(errors, "`mode`", top.mode, POLICY_MODES, "observe");
	const run = oneOf(errors, "`run`", top.run, RUN_MODES, "sequential");
	const nested = oneOf(errors, "`nested`", top.nested, NESTED_MODES, "overwrite");
	const locals: PolicyLocals = new Map([...inherited, ...parseLocals(errors, top.locals)]);
	const rules: Rule[] = [];
	if (top.rules !== undefined && !Array.isArray(top.rules)) errors.push("`rules`: must be a list");
	else if (top.rules !== undefined && top.rules.length > POLICY_LIMITS.rules) {
		errors.push(`\`rules\`: has ${top.rules.length} Rules; a Policy may have at most ${count(POLICY_LIMITS.rules)}`);
	} else (top.rules ?? []).forEach((value: unknown, index: number) => {
		const rule = parseRule(errors, `rules[${index}]`, value, locals, nested);
		if (rule) rules.push(rule);
	});
	const overrides = rules.reduce((n, rule) => n + rule.overrides.length, 0);
	if (overrides > POLICY_LIMITS.overrides) errors.push(`\`rules\`: ${overrides} overrides in all; a Policy may have at most ${POLICY_LIMITS.overrides}`);
	const policy: Policy = { version: 1, mode, run, rules };
	const classifiers = policyClassifiers(policy);
	if (classifiers.length > POLICY_LIMITS.classifiers) {
		errors.push(`\`rules\`: reads ${classifiers.length} custom Classifiers; a Policy may read at most ${POLICY_LIMITS.classifiers}`);
	}
	// A local that two Rules use gives its errors once.
	return errors.length === 0 ? { ok: true, policy, locals } : { ok: false, errors: [...new Set(errors)] };
}

/** A Policy file as read from a ref: the folder it holds (`""` for the root Policy), its path and its text. */
export interface PolicyFile {
	readonly folder: string;
	/** The path of the file in the Repo. Errors name the Policy by it. The Default Policy has the name `default_policy`. */
	readonly path: string;
	readonly text: string;
	/** `instance-config` for the Default Policy, which no file of the Repo holds; absent for a Policy file of the Repo. */
	readonly source?: "instance-config";
}

/**
 * The Default Policy as the root Policy: the YAML text of `default_policy` in the Instance config. Approvals reads it for
 * each Repo with no root Policy file.
 */
export function defaultPolicyFile(text: string): PolicyFile {
	return { folder: "", path: "default_policy", text, source: "instance-config" };
}

/** A valid Policy in its folder. The paths of its Rules are relative to that folder. */
export interface PlacedPolicy {
	readonly folder: string;
	readonly path: string;
	readonly policy: Policy;
}

/** The folder that a Policy file holds (`""` for the root Policy), or `undefined` when the path is no Policy file. */
export function policyFolder(path: string): string | undefined {
	for (const name of POLICY_PATHS) {
		if (path === name) return "";
		if (path.endsWith(`/${name}`)) return path.slice(0, -name.length - 1);
	}
	return undefined;
}

/** The path of a Policy file in a folder: `.open-ship/approvals.yml` or `.open-ship/approvals.yaml` below it. */
export function policyPathIn(folder: string, name: (typeof POLICY_PATHS)[number]): string {
	return folder === "" ? name : `${folder}/${name}`;
}

/** `path` relative to `folder`, or `undefined` when the path is not in that folder. */
export function inFolder(folder: string, path: string): string | undefined {
	if (folder === "") return path;
	return path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : undefined;
}

/** How deep a folder is: 0 for the Repo root. */
export function folderDepth(folder: string): number {
	return folder === "" ? 0 : folder.split("/").length;
}

export type PoliciesResult =
	| { readonly ok: true; readonly policies: readonly PlacedPolicy[] }
	| { readonly ok: false; readonly path: string; readonly errors: readonly string[] };

/**
 * Parse the Policy files of a Repo that an evaluation reads: the root Policy and the Nested Policies. The Policies
 * above a Nested Policy are parsed first, because their locals reach down. Past the limits on Policy files, or at the
 * first Policy with errors, the result names the file and its errors.
 */
export function parsePolicies(files: readonly PolicyFile[]): PoliciesResult {
	const ordered = [...files].sort((a, b) => folderDepth(a.folder) - folderDepth(b.folder) || a.folder.localeCompare(b.folder));
	const root = ordered[0]?.path ?? POLICY_PATH;
	const limit = policyFilesLimitError(files.length, policyFilesBytes(files));
	if (limit !== undefined) return { ok: false, path: root, errors: [limit] };
	const locals = new Map<string, PolicyLocals>();
	const policies: PlacedPolicy[] = [];
	for (const file of ordered) {
		// The nearest Policy above this one gives its locals, which hold the locals of the Policies above it.
		const above = nearestFolderAbove(locals.keys(), file.folder);
		const parsed = parsePolicy(file.text, above === undefined ? undefined : locals.get(above));
		if (!parsed.ok) return { ok: false, path: file.path, errors: parsed.errors };
		locals.set(file.folder, parsed.locals);
		policies.push({ folder: file.folder, path: file.path, policy: parsed.policy });
	}
	return { ok: true, policies };
}

/** The nearest of `folders` above `folder` (`""`, the Repo root, is above every other folder); `undefined` when none is. */
export function nearestFolderAbove(folders: Iterable<string>, folder: string): string | undefined {
	let nearest: string | undefined;
	for (const candidate of folders) {
		if (candidate === folder || inFolder(candidate, `${folder}/x`) === undefined) continue;
		if (nearest === undefined || folderDepth(candidate) > folderDepth(nearest)) nearest = candidate;
	}
	return nearest;
}

/**
 * The locals that reach a Policy in a folder from the Policy files above it, by the rule of `parsePolicies`: each
 * Policy passes on its own locals over the locals that reach it. A Policy with errors passes on only the locals that
 * reach it. `files` must hold the Policy files above each folder that the result is asked about.
 */
export function inheritedLocals(files: readonly PolicyFile[]): (folder: string) => PolicyLocals {
	const given = new Map<string, PolicyLocals>();
	const reaching = (folder: string): PolicyLocals => {
		const above = nearestFolderAbove(given.keys(), folder);
		return above === undefined ? new Map() : given.get(above)!;
	};
	const ordered = [...files].sort((a, b) => folderDepth(a.folder) - folderDepth(b.folder) || a.folder.localeCompare(b.folder));
	for (const file of ordered) {
		const inherited = reaching(file.folder);
		const parsed = parsePolicy(file.text, inherited);
		given.set(file.folder, parsed.ok ? parsed.locals : inherited);
	}
	return reaching;
}

/** The folders above `folder` that can hold a Policy, the Repo root first: `a/b` gives `""` and `a`. */
export function foldersAbove(folder: string): string[] {
	const parts = folder === "" ? [] : folder.split("/");
	return parts.map((_, i) => parts.slice(0, i).join("/"));
}

/** The bytes of Policy files, in all. */
export function policyFilesBytes(files: readonly PolicyFile[]): number {
	return files.reduce((n, f) => n + Buffer.byteLength(f.text, "utf8"), 0);
}

/**
 * The error of Policy files past the limit on Policy files per Repo (`files` files) or on their bytes in all
 * (`bytes`); `undefined` when they are in the limits. Give no `bytes` to check only the number of files.
 */
export function policyFilesLimitError(files: number, bytes = 0): string | undefined {
	if (files > POLICY_LIMITS.policyFiles) {
		return `Policy files: Open Ship found ${count(files)} Policy files; a Repo may have at most ${count(POLICY_LIMITS.policyFiles)}`;
	}
	if (bytes > POLICY_LIMITS.policyFilesBytes) {
		return `Policy files: the Policy files are ${count(bytes)} bytes in all; the Policy files of a Repo may be at most ${binarySize(POLICY_LIMITS.policyFilesBytes)} (${count(POLICY_LIMITS.policyFilesBytes)} bytes)`;
	}
	return undefined;
}

/**
 * Whether a Rule of a Policy text uses a local that the Policy does not write itself: a local of a Policy above it.
 * A text that is not a YAML mapping uses none.
 */
export function usesInheritedLocal(text: string): boolean {
	let raw: unknown;
	try {
		raw = parse(text);
	} catch {
		return false;
	}
	const isMapping = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
	if (!isMapping(raw)) return false;
	const own = isMapping(raw.locals) ? Object.keys(raw.locals) : [];
	const rules = Array.isArray(raw.rules) ? raw.rules : [];
	return rules.some(
		(rule) => isMapping(rule) && Array.isArray(rule.use) && rule.use.some((item) => typeof item === "string" && item.startsWith("@") && !own.includes(item.slice(1))),
	);
}

/**
 * Every custom Classifier (`repo/<name>`) that a Policy reads in a condition, lists as advisory or names in a Rule's
 * `findings.resolution`, once each.
 */
export function policyClassifiers(policy: Policy): string[] {
	const names = new Set<string>();
	for (const rule of policy.rules) {
		const conditions = ruleConditions(rule, "").map(([, c]) => c);
		for (const read of conditions.flatMap(classifierReads)) if (read.name.startsWith(REPO_CLASSIFIER_PREFIX)) names.add(read.name);
		for (const name of rule.advisory) names.add(name);
		// A Classifier that `findings.resolution` names must exist, so it is read with the others.
		const resolution = rule.findings?.resolution;
		if (resolution?.kind === "by-classifier") for (const name of Object.keys(resolution.from)) if (name.startsWith(REPO_CLASSIFIER_PREFIX)) names.add(name);
	}
	return [...names];
}

/**
 * Whether a Rule of a Policy calls `open-ship/code_review`: in its condition, its overrides, its `reuse` or its advisory
 * Classifiers. The parse copies each local that a Rule names with `use` into the Rule, so a call in a local counts. Rule
 * reach does not limit the answer.
 */
export function readsCodeReview(policy: Policy): boolean {
	return policy.rules.some(
		(rule) =>
			rule.advisory.includes(CODE_REVIEW) ||
			ruleConditions(rule, "").some(([, condition]) => classifierReads(condition).some((read) => read.name === CODE_REVIEW)),
	);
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

/** The Rule keys that a local can hold, and that `use` copies into a Rule. */
const LOCAL_KEYS = ["paths", "if", "verdict", "override", "advisory"] as const;
type LocalKey = (typeof LOCAL_KEYS)[number];
const LOCAL_NAME = /^[A-Za-z_][\w-]*$/;

/**
 * The `locals` of a Policy: named parts of a Rule (`paths`, `if`, `verdict`, `override`, `advisory`) that a Rule
 * copies with `use: ["@name"]`. Each local is checked here, whether a Rule uses it or not.
 */
function parseLocals(errors: string[], value: unknown): Map<string, Raw> {
	const locals = new Map<string, Raw>();
	if (value === undefined) return locals;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		errors.push("`locals`: must be a mapping of names to Rule parts, such as { strict: { verdict: ... } }");
		return locals;
	}
	const entries = Object.entries(value);
	if (entries.length > POLICY_LIMITS.locals) {
		errors.push(`\`locals\`: has ${count(entries.length)} locals; a Policy may have at most ${count(POLICY_LIMITS.locals)}`);
		return locals;
	}
	for (const [name, part] of entries) {
		const path = `locals.${name}`;
		if (!LOCAL_NAME.test(name)) {
			errors.push(`\`${path}\`: a local name has letters, digits, _ and -, and starts with a letter or _`);
			continue;
		}
		const raw = mapping(errors, path, part, LOCAL_KEYS);
		if (!raw) continue;
		if (raw.paths !== undefined) parsePaths(errors, `${path}.paths`, raw.paths);
		if (raw.if !== undefined) parseIf(errors, `${path}.if`, raw.if);
		if (raw.verdict !== undefined) parseVerdict(errors, `${path}.verdict`, raw.verdict);
		parseOverrides(errors, `${path}.override`, raw.override);
		parseAdvisory(errors, `${path}.advisory`, raw.advisory);
		locals.set(name, raw);
	}
	return locals;
}

/**
 * The Rule with the parts of the locals that its `use` names. A key that the Rule writes itself wins over a local's.
 * `at` gives, for each key, the path that error messages name: the Rule's or the local's.
 */
function applyUse(errors: string[], path: string, own: Raw, locals: PolicyLocals): { raw: Raw; at: Record<LocalKey, string> } {
	const at = Object.fromEntries(LOCAL_KEYS.map((key) => [key, path])) as Record<LocalKey, string>;
	if (own.use === undefined) return { raw: own, at };
	if (!Array.isArray(own.use) || own.use.length === 0) {
		errors.push(`\`${path}.use\`: must be a list of locals, such as ["@strict"]`);
		return { raw: own, at };
	}
	if (own.use.length > POLICY_LIMITS.namesPerUse) {
		errors.push(`\`${path}.use\`: has ${own.use.length} names; a use may have at most ${POLICY_LIMITS.namesPerUse}`);
		return { raw: own, at };
	}
	const raw: Raw = { ...own };
	const givenBy = new Map<LocalKey, string>();
	own.use.forEach((item: unknown, i: number) => {
		const name = typeof item === "string" && item.startsWith("@") ? item.slice(1) : "";
		if (name === "") {
			errors.push(`\`${path}.use[${i}]\`: must be @<name> of a local, such as "@strict"`);
			return;
		}
		const local = locals.get(name);
		if (!local) {
			errors.push(`\`${path}.use[${i}]\`: @${name} is not a local (${localNames(locals)})`);
			return;
		}
		for (const key of LOCAL_KEYS) {
			if (local[key] === undefined || own[key] !== undefined) continue;
			const earlier = givenBy.get(key);
			if (earlier !== undefined) {
				errors.push(`\`${path}.use\`: ${earlier} and @${name} both hold ${key}; write ${key} on the Rule, or use only one of them`);
				continue;
			}
			givenBy.set(key, `@${name}`);
			raw[key] = local[key];
			at[key] = `locals.${name}`;
		}
	});
	return { raw, at };
}

/** The local names, for an error about a name that is not one. */
function localNames(locals: PolicyLocals): string {
	if (locals.size === 0) return "this Policy has no locals";
	const names = [...locals.keys()];
	const shown = names.slice(0, 10).join(", ");
	return `locals: ${names.length > 10 ? `${shown} and ${names.length - 10} more` : shown}`;
}

function parsePaths(errors: string[], path: string, value: unknown): string[] {
	const paths: string[] = [];
	if (!Array.isArray(value) || value.length === 0) {
		errors.push(`\`${path}\`: must be a list of path patterns`);
	} else if (value.length > POLICY_LIMITS.patternsPerRule) {
		errors.push(`\`${path}\`: has ${value.length} patterns; a Rule may have at most ${count(POLICY_LIMITS.patternsPerRule)}`);
	} else {
		value.forEach((p: unknown, i: number) => {
			const problem = typeof p === "string" ? patternError(p) : "must be a text";
			if (problem) errors.push(`\`${path}[${i}]\`: ${problem}`);
			else paths.push(p as string);
		});
	}
	return paths;
}

function parseRule(errors: string[], path: string, value: unknown, locals: PolicyLocals, nestedDefault: NestedMode): Rule | undefined {
	const own = mapping(errors, path, value, ["purpose", "paths", "if", "verdict", "override", "advisory", "reuse", "use", "findings", "nested"]);
	if (!own) return undefined;
	const before = errors.length;
	const { raw, at } = applyUse(errors, path, own, locals);
	if (typeof raw.purpose !== "string" || raw.purpose.trim() === "") errors.push(`\`${path}.purpose\`: must be a short text`);
	else if (raw.purpose.length > POLICY_LIMITS.purposeCharacters) {
		errors.push(`\`${path}.purpose\`: has ${raw.purpose.length} characters; a purpose may have at most ${count(POLICY_LIMITS.purposeCharacters)}`);
	}
	const paths = parsePaths(errors, `${at.paths}.paths`, raw.paths);
	let condition: Condition | undefined;
	if (raw.if !== undefined) condition = parseIf(errors, `${at.if}.if`, raw.if);
	const advisory = parseAdvisory(errors, `${at.advisory}.advisory`, raw.advisory);
	// A Rule with advisory Classifiers may leave out the Verdict: it then only runs them.
	const advisoryOnly = raw.verdict === undefined && advisory.length > 0;
	if (advisoryOnly && (raw.if !== undefined || raw.override !== undefined || raw.reuse !== undefined)) {
		errors.push(`\`${path}\`: a Rule with no verdict only runs its advisory Classifiers; it takes no if, no override and no reuse`);
	}
	const reuse = raw.reuse === undefined ? undefined : parseReuse(errors, `${path}.reuse`, raw.reuse, false);
	const verdict = advisoryOnly ? undefined : parseVerdict(errors, `${at.verdict}.verdict`, raw.verdict);
	const overrides = parseOverrides(errors, `${at.override}.override`, raw.override);
	const findings = raw.findings === undefined ? undefined : parseFindings(errors, `${path}.findings`, raw.findings);
	const nested = oneOf(errors, `\`${path}.nested\``, raw.nested, NESTED_MODES, nestedDefault);
	if (errors.length > before || (!verdict && !advisoryOnly)) return undefined;
	return {
		purpose: (raw.purpose as string).trim(),
		paths,
		...(condition && { if: condition }),
		verdict,
		overrides,
		advisory,
		...(reuse && { reuse }),
		...(findings && { findings }),
		nested,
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
		const raw = mapping(errors, at, item, ["if", "verdict", "reuse"]);
		if (!raw) return;
		if (raw.if === undefined) errors.push(`\`${at}.if\`: is required`);
		const condition = raw.if === undefined ? undefined : parseIf(errors, `${at}.if`, raw.if);
		const reuse = raw.reuse === undefined ? undefined : parseReuse(errors, `${at}.reuse`, raw.reuse, true);
		if (raw.verdict === undefined) {
			// An override may change only what a push keeps.
			if (raw.reuse === undefined) errors.push(`\`${at}.verdict\`: is required (or reuse)`);
			else if (condition && reuse !== undefined) overrides.push({ if: condition, reuse });
			return;
		}
		const verdict = mapping(errors, `${at}.verdict`, raw.verdict, ["open_ship", "seats", "max_age"]);
		if (!verdict) return;
		if (verdict.open_ship === undefined && verdict.seats === undefined && verdict.max_age === undefined) {
			errors.push(`\`${at}.verdict\`: must write open_ship, seats, max_age or more than one of them`);
			return;
		}
		const openShip = verdict.open_ship === undefined ? undefined : oneOf(errors, `\`${at}.verdict.open_ship\``, verdict.open_ship, OPEN_SHIP_ACTIONS, "blocks");
		const seats = verdict.seats === undefined ? undefined : parseSeats(errors, `${at}.verdict.seats`, verdict.seats);
		const maxAge = verdict.max_age === undefined ? undefined : parseMaxAge(errors, `${at}.verdict.max_age`, verdict.max_age);
		if (condition) {
			overrides.push({ if: condition, ...(openShip && { openShip }), ...(seats && { seats }), ...(maxAge !== undefined && { maxAge }), ...(reuse !== undefined && { reuse }) });
		}
	});
	return overrides;
}

/** No reuse: `reuse: false`. */
const KEEP_NOTHING: Reuse = { classifiers: {} };

/**
 * A `reuse` value: a condition (keeps approvals and Classifier answers), `false`, or a mapping from `seats` and
 * Classifier names to conditions. An override takes the same forms, and `unset`, which removes the Rule's `reuse`.
 */
function parseReuse(errors: string[], path: string, value: unknown, override: boolean): Reuse | null | undefined {
	if (value === false) return KEEP_NOTHING;
	if (value === "unset") {
		if (override) return null;
		errors.push(`\`${path}\`: unset only removes the Rule's reuse in an override; write false here`);
		return undefined;
	}
	if (value === true || typeof value === "string") {
		const condition = parseIf(errors, path, value);
		if (!condition) return undefined;
		return { seats: condition, all: condition, classifiers: {} };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		errors.push(`\`${path}\`: must be a condition, false, or a mapping such as {seats: "open-ship/diff <= same_intent"}`);
		return undefined;
	}
	const before = errors.length;
	let seats: Condition | undefined;
	const classifiers: Record<string, Condition> = {};
	for (const [key, raw] of Object.entries(value)) {
		const at = `${path}.${key}`;
		if (key === "seats") {
			seats = parseIf(errors, at, raw);
			continue;
		}
		if (key === DIFF) {
			errors.push(`\`${at}\`: ${DIFF} answers for each push and is never kept`);
			continue;
		}
		const custom = key.startsWith(REPO_CLASSIFIER_PREFIX) && CLASSIFIER_NAME.test(key.slice(REPO_CLASSIFIER_PREFIX.length));
		if (key !== CODE_REVIEW && !custom) {
			errors.push(`\`${at}\`: unknown key (known keys here: seats, ${CODE_REVIEW}, repo/<name>)`);
			continue;
		}
		const condition = parseIf(errors, at, raw);
		if (condition) classifiers[key] = condition;
	}
	if (errors.length > before) return undefined;
	return { ...(seats && { seats }), classifiers };
}

function parseVerdict(errors: string[], path: string, value: unknown): Verdict | undefined {
	if (value === undefined) {
		errors.push(`\`${path}\`: is required`);
		return undefined;
	}
	const raw = mapping(errors, path, value, ["open_ship", "seats", "max_age"]);
	if (!raw) return undefined;
	if (raw.open_ship === undefined) errors.push(`\`${path}.open_ship\`: is required (one of ${OPEN_SHIP_ACTIONS.join(", ")})`);
	const openShip = oneOf(errors, `\`${path}.open_ship\``, raw.open_ship, OPEN_SHIP_ACTIONS, "blocks");
	// No Seats: nobody has to approve.
	const seats = raw.seats === undefined ? [] : parseSeats(errors, `${path}.seats`, raw.seats);
	const maxAge = raw.max_age === undefined ? undefined : parseMaxAge(errors, `${path}.max_age`, raw.max_age);
	return { openShip, seats, ...(maxAge !== undefined && { maxAge }) };
}

const MAX_AGE_UNITS: Readonly<Record<string, number>> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
/** The shortest and the longest `max_age`: 1 minute and 83 days. */
const MAX_AGE_RANGE = [60_000, 83 * 86_400_000] as const;

/** A `max_age` such as `24h`, in milliseconds: a whole number and one unit (`s`, `m`, `h` or `d`), from 1m to 83d. */
function parseMaxAge(errors: string[], path: string, value: unknown): number | undefined {
	const match = typeof value === "string" ? /^(\d+)([smhd])$/.exec(value.trim()) : null;
	const ms = match ? Number(match[1]) * MAX_AGE_UNITS[match[2]!]! : Number.NaN;
	if (ms >= MAX_AGE_RANGE[0] && ms <= MAX_AGE_RANGE[1]) return ms;
	errors.push(`\`${path}\`: must be a whole number and one unit (s, m, h or d), from 1m to 83d, such as 24h`);
	return undefined;
}

/** A `max_age` in milliseconds as people write it: `7d`, `36h`, `90m` or `30s`. */
export function maxAgeText(ms: number): string {
	for (const unit of ["d", "h", "m"]) if (ms % MAX_AGE_UNITS[unit]! === 0) return `${ms / MAX_AGE_UNITS[unit]!}${unit}`;
	return `${Math.round(ms / 1000)}s`;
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

/** A size in bytes as people read it: `448 KiB` or `8 MiB`, in the largest unit that divides it. */
function binarySize(bytes: number): string {
	if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
	if (bytes % 1024 === 0) return `${bytes / 1024} KiB`;
	return `${count(bytes)} bytes`;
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


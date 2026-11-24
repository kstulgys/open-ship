// The Policy parser and validator. A Policy is `.open-ship/approvals.yml`, version 1. Open Ship reads the Policy only
// from the default branch, so a pull request cannot change the rules it is judged by. Unknown keys are refused.
import { parse } from "yaml";
import { patternError } from "./paths.ts";

export const POLICY_PATH = ".open-ship/approvals.yml";

export const POLICY_MODES = ["observe", "enforce"] as const;
export type PolicyMode = (typeof POLICY_MODES)[number];

/** What Open Ship may do for a Rule, from the least strict to the strictest. */
export const OPEN_SHIP_ACTIONS = ["approves", "comments", "blocks"] as const;
export type OpenShipAction = (typeof OPEN_SHIP_ACTIONS)[number];

/**
 * One entry of a People list. `exclude` entries (written with a leading `!`) remove people that other entries let in.
 */
export type PeopleEntry =
	| { readonly kind: "humans" | "bots" | "everyone" | "pr/authors" | "pr/opened_by"; readonly exclude: boolean }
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

export interface Rule {
	readonly purpose: string;
	readonly paths: readonly string[];
	readonly verdict: Verdict;
}

export interface Policy {
	readonly version: 1;
	readonly mode: PolicyMode;
	readonly rules: readonly Rule[];
}

export type PolicyResult = { readonly ok: true; readonly policy: Policy } | { readonly ok: false; readonly errors: readonly string[] };

const KEYWORDS = ["humans", "bots", "everyone", "pr/authors", "pr/opened_by"] as const;
/** Rule keys from the spec that a later version of Open Ship reads. They are refused until then. */
const LATER_RULE_KEYS: Readonly<Record<string, string>> = {
	if: "Rule conditions",
	override: "Rule overrides",
	advisory: "Advisory Classifiers",
};
const LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const TEAM = /^([a-z\d][a-z\d-]*)\/([a-z\d][a-z\d_.-]*)$/i;

/** The People list that a Seat count with no `from` uses: any person. */
export const ANY_PERSON: PeopleList = [{ kind: "humans", exclude: false }];

/** Parse and validate the text of a Policy. Each error names the key it is about. */
export function parsePolicy(text: string): PolicyResult {
	let raw: unknown;
	try {
		raw = parse(text);
	} catch (error) {
		return { ok: false, errors: [`The file is not valid YAML: ${(error as Error).message.split("\n")[0]}`] };
	}
	const errors: string[] = [];
	const top = mapping(errors, "", raw ?? {}, ["version", "mode", "rules"]) ?? {};
	if (top.version !== 1) errors.push("`version`: must be 1");
	const mode = oneOf(errors, "mode", top.mode, POLICY_MODES, "observe");
	const rules: Rule[] = [];
	if (top.rules !== undefined && !Array.isArray(top.rules)) errors.push("`rules`: must be a list");
	else (top.rules ?? []).forEach((value: unknown, index: number) => {
		const rule = parseRule(errors, `rules[${index}]`, value);
		if (rule) rules.push(rule);
	});
	return errors.length === 0 ? { ok: true, policy: { version: 1, mode, rules } } : { ok: false, errors };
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
	const raw = mapping(errors, path, value, ["purpose", "paths", "verdict", ...Object.keys(LATER_RULE_KEYS)]);
	if (!raw) return undefined;
	const before = errors.length;
	for (const [key, feature] of Object.entries(LATER_RULE_KEYS)) {
		if (raw[key] !== undefined) errors.push(`\`${path}.${key}\`: ${feature} are not supported in this version of Open Ship`);
	}
	if (typeof raw.purpose !== "string" || raw.purpose.trim() === "") errors.push(`\`${path}.purpose\`: must be a short text`);
	const paths: string[] = [];
	if (!Array.isArray(raw.paths) || raw.paths.length === 0) {
		errors.push(`\`${path}.paths\`: must be a list of path patterns`);
	} else {
		raw.paths.forEach((p: unknown, i: number) => {
			const problem = typeof p === "string" ? patternError(p) : "must be a text";
			if (problem) errors.push(`\`${path}.paths[${i}]\`: ${problem}`);
			else paths.push(p as string);
		});
	}
	const verdict = parseVerdict(errors, `${path}.verdict`, raw.verdict);
	if (errors.length > before || !verdict) return undefined;
	return { purpose: (raw.purpose as string).trim(), paths, verdict };
}

function parseVerdict(errors: string[], path: string, value: unknown): Verdict | undefined {
	if (value === undefined) {
		errors.push(`\`${path}\`: is required`);
		return undefined;
	}
	const raw = mapping(errors, path, value, ["open_ship", "seats"]);
	if (!raw) return undefined;
	if (raw.open_ship === undefined) errors.push(`\`${path}.open_ship\`: is required (one of ${OPEN_SHIP_ACTIONS.join(", ")})`);
	const openShip = oneOf(errors, `${path}.open_ship`, raw.open_ship, OPEN_SHIP_ACTIONS, "blocks");
	const seats: SeatGroup[] = [];
	const s = raw.seats;
	if (s === undefined) {
		// No Seats: nobody has to approve.
	} else if (typeof s === "number") {
		if (!Number.isInteger(s) || s < 0) errors.push(`\`${path}.seats\`: must be a whole number, 0 or more`);
		else if (s > 0) seats.push({ count: s, from: ANY_PERSON });
	} else if (Array.isArray(s)) {
		s.forEach((group: unknown, i: number) => {
			const g = mapping(errors, `${path}.seats[${i}]`, group, ["count", "from"]);
			if (!g) return;
			const count = g.count;
			if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
				errors.push(`\`${path}.seats[${i}].count\`: must be a whole number, 1 or more`);
			}
			const from = parsePeople(errors, `${path}.seats[${i}].from`, g.from);
			if (from && typeof count === "number") seats.push({ count, from });
		});
	} else {
		errors.push(`\`${path}.seats\`: must be a number or a list of {count, from}`);
	}
	return { openShip, seats };
}

function parsePeople(errors: string[], path: string, value: unknown): PeopleList | undefined {
	const items = typeof value === "string" ? [value] : value;
	if (!Array.isArray(items) || items.length === 0) {
		errors.push(`\`${path}\`: must be a People list (a list such as [humans, "!pr/authors"])`);
		return undefined;
	}
	const list: PeopleEntry[] = [];
	items.forEach((item: unknown, i: number) => {
		const entry = typeof item === "string" ? parsePeopleEntry(item.trim()) : undefined;
		if (!entry) {
			errors.push(
				`\`${path}[${i}]\`: ${JSON.stringify(item)} is not a People list entry (humans, bots, everyone, a login, org/team, bot:<name>, pr/authors, pr/opened_by, or one of these after !)`,
			);
		} else list.push(entry);
	});
	if (list.length !== items.length) return undefined;
	return list;
}

function parsePeopleEntry(text: string): PeopleEntry | undefined {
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

function oneOf<T extends string>(errors: string[], path: string, value: unknown, allowed: readonly T[], fallback: T): T {
	if (value === undefined) return fallback;
	if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
	errors.push(`\`${path}\`: must be one of ${allowed.join(", ")} (found ${JSON.stringify(value)})`);
	return fallback;
}

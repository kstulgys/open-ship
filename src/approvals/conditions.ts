// Rule conditions: the `if` of a Rule or an override. A condition is `true`, `false`, or a text such as
// `"pr/files_changed <= 3 AND ALL pr/authors = acme/payments"`. It compares facts of the pull request and of the Rule,
// and Classifier results, with =, !=, <, <=, > and >=, joined with AND or OR (one kind on each level, parentheses to
// mix). ANY or ALL stands before the facts that hold several people. A condition is true, false, or has no answer yet
// because a Classifier it reads is still running (`pending`) or ended with no result (`error` or `incomplete`).
// The built-in Classifiers are `open-ship/code_review` (pass or fail) and `open-ship/diff` (trivial, same_intent or
// different). Custom Classifiers are read as `repo/<name>` or `repo/<name>.<output>`, and `repo/<name> = error` or
// `= incomplete` asks how a run ended with no result. `repo/<name>.severity` reads the open Findings that a custom
// Classifier with the `findings` tool posted, as `open-ship/code_review.severity` reads those of the Review.
// A call gives a Classifier inputs: `repo/<name>(<input>=<value>)`, `repo/<name>(<input>=<value>).<output>`, or
// `open-ship/code_review(level=deep)`.
import { REVIEW_LEVELS } from "../instance-config/instance-config.ts";
import { compilePaths, type PathMatcher } from "./paths.ts";
import { type PeopleEntry, type PeopleList, parsePeopleEntry } from "./policy.ts";

/** The longest condition text and the deepest parentheses that a Policy may hold. */
export const MAX_CONDITION_CHARS = 4096;
export const MAX_CONDITION_DEPTH = 8;

export const COUNT_FACTS = [
	"pr/files_changed",
	"pr/files_added",
	"pr/files_removed",
	"pr/diff_lines",
	"rule/files_changed",
	"rule/files_added",
	"rule/files_removed",
] as const;
export type CountFact = (typeof COUNT_FACTS)[number];

/** The built-in Classifier: `pass` when no Important Finding of the Review is open, otherwise `fail`. */
export const CODE_REVIEW = "open-ship/code_review";
/**
 * The built-in Diff Classifier: how the diff of the head commit differs from the diff of the last head commit that
 * Approvals evaluated. Ordinal, least first: `trivial` (the same lines added and removed), `same_intent` or
 * `different`.
 */
export const DIFF = "open-ship/diff";
export const DIFF_VALUES = ["trivial", "same_intent", "different"] as const;
export type DiffValue = (typeof DIFF_VALUES)[number];
/** A Classifier: `open-ship/code_review`, `open-ship/diff` or a custom one, `repo/<name>`. */
export type ClassifierName = string;
/** The prefix of a custom Classifier's name in a condition. */
export const REPO_CLASSIFIER_PREFIX = "repo/";
/** The name of a custom Classifier: its folder under `.open-ship/classifiers/`. */
export const CLASSIFIER_NAME = /^[a-z0-9_]{1,64}$/;
/** The name of a Classifier output, and a word that an output answers. */
export const OUTPUT_WORD = /^[a-z0-9][a-z0-9_]{0,63}$/;

/** A value that a call gives an input, as written: a word, a whole number, or a list of words in brackets. */
export type InputValue = string | readonly string[];
/** The inputs that a call of a Classifier gives, by input name. A call with no parentheses gives none. */
export type CallInputs = Readonly<Record<string, InputValue>>;

/** A Classifier call as text, such as `repo/change_risk(depth=2)`: the name, then the inputs in name order. */
export function callText(name: ClassifierName, inputs?: CallInputs): string {
	const entries = Object.entries(inputs ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	if (entries.length === 0) return name;
	return `${name}(${entries.map(([k, v]) => `${k}=${typeof v === "string" ? v : `[${v.join(", ")}]`}`).join(", ")})`;
}

/** The Classifier name of a call text. */
export function callName(text: string): ClassifierName {
	const open = text.indexOf("(");
	return open < 0 ? text : text.slice(0, open);
}

/** One output of a custom Classifier's answer, with the scale it was given on. */
export type AnswerValue =
	| { readonly type: "criteria"; readonly value: string; readonly values: readonly string[] }
	| { readonly type: "ordinal"; readonly value: string; readonly values: readonly string[] }
	| { readonly type: "numeric"; readonly value: number };

/** The answer of a custom Classifier: a value for each of its outputs. */
export interface ClassifierAnswer {
	readonly outputs: Readonly<Record<string, AnswerValue>>;
	/** The payer line of the run that answered: who paid for its model calls. */
	readonly payerLine?: string;
	/** When the run answered, in epoch milliseconds, for `max_age`. No time: the answer never gets too old. */
	readonly answeredAt?: number;
	/**
	 * The open Findings that the Classifier posted with its `findings` tool, for `repo/<name>.severity`. None when the
	 * Classifier has no `findings` tool, or when its run could not post (a fork pull request, an author without write access).
	 */
	readonly postedFindings?: readonly ReviewFinding[];
}

/** The Severity of the open Findings of a Review, from the least to the worst. Pre-existing Findings do not count. */
export const FINDING_SEVERITIES = ["none", "nit", "important"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/**
 * A Finding that counts toward a Classifier answer: one that the Review of the head commit reported, or one whose
 * thread is open. `resolvedBy` lists each person who resolved it with `approvals resolve`; their resolution counts
 * only where the Rule's `findings.resolution` names them.
 */
export interface ReviewFinding {
	readonly id: string;
	readonly severity: "nit" | "important";
	readonly resolvedBy: readonly string[];
}

/** The answer of `open-ship/code_review`: the Findings of the Review, before any Rule's Finding resolution. */
export interface ReviewFindings {
	readonly findings: readonly ReviewFinding[];
	/** When the Review completed, in epoch milliseconds, for `max_age`. No time: the answer never gets too old. */
	readonly answeredAt?: number;
}

/**
 * A Classifier result as a condition reads it. `pending`: the run has not ended. `error`: it ended with no result, or
 * could not run. `incomplete`: it ran and ended with no answer. `unvouched`: a fork pull request's answer, which does
 * not count until a maintainer vouches for the commit. `expired`: an answer older than the `max_age` of the Policy, which
 * does not count. Custom Classifiers answer with a `ClassifierAnswer`.
 */
export type ClassifierValue = "pass" | "fail" | "pending" | "error" | "incomplete" | "unvouched" | "expired" | ClassifierAnswer | ReviewFindings;

export type CompareOp = "=" | "!=" | "<" | "<=" | ">" | ">=";
export type Quantifier = "ANY" | "ALL";

export type Condition =
	| { readonly kind: "const"; readonly value: boolean }
	| { readonly kind: "and" | "or"; readonly parts: readonly Condition[] }
	| { readonly kind: "count"; readonly fact: CountFact; readonly op: CompareOp; readonly value: number | CountFact }
	| {
			readonly kind: "people";
			readonly fact: "pr/authors" | "pr/approved_by";
			readonly quantifier: Quantifier;
			readonly op: "=" | "!=";
			readonly list: PeopleList;
	  }
	| { readonly kind: "no-approver"; readonly op: "=" | "!=" }
	| { readonly kind: "opener"; readonly op: "=" | "!="; readonly list: PeopleList }
	| { readonly kind: "base"; readonly op: "=" | "!="; readonly patterns: readonly string[]; readonly matcher: PathMatcher }
	| { readonly kind: "classifier"; readonly name: ClassifierName; readonly inputs?: CallInputs; readonly op: "=" | "!="; readonly value: "pass" | "fail" }
	| { readonly kind: "diff"; readonly name: typeof DIFF; readonly op: CompareOp; readonly value: DiffValue }
	| {
			readonly kind: "repo";
			readonly name: ClassifierName;
			readonly inputs?: CallInputs;
			readonly output?: string;
			readonly op: CompareOp;
			readonly value: string;
	  }
	| { readonly kind: "no-result"; readonly name: ClassifierName; readonly inputs?: CallInputs; readonly value: "error" | "incomplete" }
	| { readonly kind: "code-review-severity"; readonly name: typeof CODE_REVIEW; readonly op: CompareOp; readonly value: FindingSeverity }
	| { readonly kind: "repo-severity"; readonly name: ClassifierName; readonly inputs?: CallInputs; readonly op: CompareOp; readonly value: FindingSeverity }
	| { readonly kind: "finding-severity"; readonly op: CompareOp; readonly value: FindingSeverity };

/** The fact that a resolution set reads: the Severity of the one Finding that it gives a People list. */
export const FINDING_SEVERITY = "finding/severity";

/** A part of a condition that reads a Classifier. */
export type ClassifierRead = Extract<Condition, { kind: "classifier" | "diff" | "repo" | "no-result" | "code-review-severity" | "repo-severity" }>;

export type ConditionResult = { readonly ok: true; readonly condition: Condition } | { readonly ok: false; readonly error: string };

export interface ConditionPerson {
	readonly login: string;
	readonly isBot: boolean;
}

/** What a condition reads. Counts of `rule/` facts are of the files that the Rule's paths match. */
export interface ConditionFacts {
	count(fact: CountFact): number;
	readonly authors: readonly ConditionPerson[];
	readonly approvedBy: readonly ConditionPerson[];
	readonly opener: ConditionPerson;
	readonly baseRef: string;
	inPeopleList(person: ConditionPerson, list: PeopleList): Promise<boolean>;
	/** The result of a Classifier call. `inputs`: the inputs that the call gives, none for a call with no parentheses. */
	classifier(name: ClassifierName, inputs?: CallInputs): Promise<ClassifierValue>;
	/** Whether the Finding resolution of a Finding of a Classifier counts for the Rule; no resolution counts without it. */
	resolves?(finding: ReviewFinding, classifier: ClassifierName): Promise<boolean>;
	/** The Finding that the `if` of a resolution set reads as `finding/severity`. */
	readonly finding?: ReviewFinding;
}

/** The value of a condition: true, false, or no answer because a Classifier is running or had no result. */
export type Truth = "true" | "false" | "pending" | "error";

/** Parse the `if` of a Rule or an override, as YAML gives it. `finding`: the `if` of a resolution set, which reads `finding/severity`. */
export function parseCondition(value: unknown, options: { readonly finding?: boolean } = {}): ConditionResult {
	if (typeof value === "boolean") return { ok: true, condition: { kind: "const", value } };
	if (typeof value !== "string" || value.trim() === "") return { ok: false, error: "must be true, false or a condition text" };
	if (value.length > MAX_CONDITION_CHARS) {
		return { ok: false, error: `is ${value.length} characters long; a condition may be at most ${MAX_CONDITION_CHARS} characters` };
	}
	try {
		const parser = new Parser(tokenize(value), options.finding === true);
		const condition = parser.expression(0);
		parser.end();
		return { ok: true, condition };
	} catch (error) {
		if (error instanceof ConditionError) return { ok: false, error: error.message };
		throw error;
	}
}

/** Whether a condition reads a Classifier result. */
export function readsClassifier(condition: Condition): boolean {
	return classifierReads(condition).length > 0;
}

/** Every part of a condition that reads a Classifier, in order. */
export function classifierReads(condition: Condition): ClassifierRead[] {
	if (
		condition.kind === "classifier" ||
		condition.kind === "diff" ||
		condition.kind === "repo" ||
		condition.kind === "no-result" ||
		condition.kind === "code-review-severity" ||
		condition.kind === "repo-severity"
	) {
		return [condition];
	}
	if (condition.kind === "and" || condition.kind === "or") return condition.parts.flatMap(classifierReads);
	return [];
}

/**
 * Evaluate a condition. Parts that read only facts go first, so a fact that settles the condition keeps a Classifier
 * from being asked. AND is false once one part is false, and OR is true once one part is true, even when another part
 * has no answer.
 */
export async function evaluateCondition(condition: Condition, facts: ConditionFacts): Promise<Truth> {
	switch (condition.kind) {
		case "const":
			return condition.value ? "true" : "false";
		case "and":
		case "or": {
			const settles: Truth = condition.kind === "and" ? "false" : "true";
			const ordered = [...condition.parts].sort((a, b) => Number(readsClassifier(a)) - Number(readsClassifier(b)));
			let open: Truth | undefined;
			for (const part of ordered) {
				const value = await evaluateCondition(part, facts);
				if (value === settles) return settles;
				if (value === "pending" || (value === "error" && open !== "pending")) open = value;
			}
			return open ?? (condition.kind === "and" ? "true" : "false");
		}
		case "count": {
			const left = facts.count(condition.fact);
			const right = typeof condition.value === "number" ? condition.value : facts.count(condition.value);
			return truth(compare(left, condition.op, right));
		}
		case "people": {
			const people = condition.fact === "pr/authors" ? facts.authors : facts.approvedBy;
			const inside = await Promise.all(people.map((p) => facts.inPeopleList(p, condition.list)));
			const any = inside.some(Boolean);
			const all = inside.length > 0 && inside.every(Boolean);
			// `ANY x != list` is "not ALL x = list", and `ALL x != list` is "not ANY x = list".
			if (condition.op === "=") return truth(condition.quantifier === "ANY" ? any : all);
			return truth(condition.quantifier === "ANY" ? !all : !any);
		}
		case "no-approver":
			return truth((facts.approvedBy.length === 0) === (condition.op === "="));
		case "opener": {
			const inside = await facts.inPeopleList(facts.opener, condition.list);
			return truth(inside === (condition.op === "="));
		}
		case "base":
			return truth(condition.matcher.matches(facts.baseRef) === (condition.op === "="));
		case "classifier": {
			const value = await facts.classifier(condition.name, condition.inputs);
			const missing = noAnswer(value);
			if (missing) return missing;
			const severity = await openSeverity(value, condition.name, facts);
			if (severity === undefined) return "error";
			const answer = severity === "important" ? "fail" : "pass";
			return truth((answer === condition.value) === (condition.op === "="));
		}
		case "diff":
		case "repo": {
			const value = await facts.classifier(condition.name, condition.kind === "repo" ? condition.inputs : undefined);
			const missing = noAnswer(value);
			if (missing) return missing;
			if (typeof value !== "object" || !("outputs" in value)) return "error";
			return compareAnswer(value, condition.kind === "repo" ? condition.output : undefined, condition.op, condition.value);
		}
		case "no-result": {
			const value = await facts.classifier(condition.name, condition.inputs);
			if (value === "pending" || value === "unvouched") return "pending";
			return truth(value === condition.value);
		}
		case "code-review-severity":
		case "repo-severity": {
			const value = await facts.classifier(condition.name, condition.kind === "repo-severity" ? condition.inputs : undefined);
			const missing = noAnswer(value);
			if (missing) return missing;
			const severity = await openSeverity(value, condition.name, facts);
			if (severity === undefined) return "error";
			return truth(compare(FINDING_SEVERITIES.indexOf(severity), condition.op, FINDING_SEVERITIES.indexOf(condition.value)));
		}
		case "finding-severity": {
			if (!facts.finding) return "error";
			return truth(compare(FINDING_SEVERITIES.indexOf(facts.finding.severity), condition.op, FINDING_SEVERITIES.indexOf(condition.value)));
		}
	}
}

/** The answer of `open-ship/diff`, as a condition reads it: one ordinal output, `diff`. */
export function diffAnswer(value: DiffValue, payerLine?: string, answeredAt?: number): ClassifierAnswer {
	return {
		outputs: { diff: { type: "ordinal", value, values: DIFF_VALUES } },
		...(payerLine !== undefined && { payerLine }),
		...(answeredAt !== undefined && { answeredAt }),
	};
}

/**
 * The worst Severity of the Findings that are still open for the Rule: a Finding whose resolution counts for the Rule
 * is not open. `undefined` for a value that has no Findings.
 */
async function openSeverity(value: ClassifierValue, name: ClassifierName, facts: ConditionFacts): Promise<FindingSeverity | undefined> {
	if (value === "pass") return "none";
	if (value === "fail") return "important";
	if (typeof value !== "object") return undefined;
	const findings = "findings" in value ? value.findings : value.postedFindings;
	if (findings === undefined) return undefined;
	let worst = 0;
	for (const finding of findings) {
		const rank = FINDING_SEVERITIES.indexOf(finding.severity);
		if (rank <= worst) continue;
		if (finding.resolvedBy.length > 0 && (await facts.resolves?.(finding, name))) continue;
		worst = rank;
	}
	return FINDING_SEVERITIES[worst];
}

/** What a comparison gives when the Classifier has no answer that counts: wait for it, or no result. */
function noAnswer(value: ClassifierValue): Truth | undefined {
	if (value === "pending" || value === "unvouched") return "pending";
	if (value === "error" || value === "incomplete" || value === "expired") return "error";
	return undefined;
}

/**
 * Compare one output of an answer. With no output named, the answer's only output is read. Ordinal outputs compare
 * by their place on the scale, least first; criteria outputs take only = and !=.
 */
function compareAnswer(answer: ClassifierAnswer, output: string | undefined, op: CompareOp, value: string): Truth {
	const names = Object.keys(answer.outputs);
	const name = output ?? (names.length === 1 ? names[0] : undefined);
	const answered = name === undefined ? undefined : answer.outputs[name];
	if (!answered) return "error";
	if (answered.type === "numeric") {
		if (!/^-?\d+$/.test(value)) return "error";
		return truth(compare(answered.value, op, Number(value)));
	}
	if (answered.type === "ordinal") {
		const right = answered.values.indexOf(value);
		if (right < 0) return "error";
		return truth(compare(answered.values.indexOf(answered.value), op, right));
	}
	if (op !== "=" && op !== "!=") return "error";
	return truth((answered.value === value) === (op === "="));
}

function truth(value: boolean): Truth {
	return value ? "true" : "false";
}

function compare(left: number, op: CompareOp, right: number): boolean {
	switch (op) {
		case "=":
			return left === right;
		case "!=":
			return left !== right;
		case "<":
			return left < right;
		case "<=":
			return left <= right;
		case ">":
			return left > right;
		case ">=":
			return left >= right;
	}
}

class ConditionError extends Error {}

type Token =
	| { readonly type: "word"; readonly text: string }
	| { readonly type: "quoted"; readonly text: string }
	| { readonly type: "op"; readonly text: CompareOp }
	| { readonly type: "(" | ")" | "[" | "]" | "," };

function tokenize(text: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < text.length) {
		const c = text[i]!;
		if (/\s/.test(c)) {
			i++;
		} else if (c === "(" || c === ")" || c === "[" || c === "]" || c === ",") {
			tokens.push({ type: c });
			i++;
		} else if (c === "'") {
			let out = "";
			i++;
			while (i < text.length && text[i] !== "'") {
				if (text[i] === "\\" && i + 1 < text.length) i++;
				out += text[i];
				i++;
			}
			if (i >= text.length) throw new ConditionError("has a quote (') that is not closed");
			i++;
			tokens.push({ type: "quoted", text: out });
		} else if (c === "=" || c === "!" || c === "<" || c === ">") {
			const two = text.slice(i, i + 2);
			if (two === "!=" || two === "<=" || two === ">=") {
				tokens.push({ type: "op", text: two });
				i += 2;
			} else if (c === "!") {
				throw new ConditionError("has a ! that is not part of != (put a People list entry such as '!pr/authors' in single quotes)");
			} else {
				tokens.push({ type: "op", text: c as CompareOp });
				i++;
			}
		} else {
			const match = /^[^\s()[\],'=!<>]+/.exec(text.slice(i))!;
			tokens.push({ type: "word", text: match[0] });
			i += match[0].length;
		}
	}
	return tokens;
}

function describe(token: Token | undefined): string {
	if (!token) return "the end of the condition";
	if (token.type === "word" || token.type === "op") return `"${token.text}"`;
	if (token.type === "quoted") return `'${token.text}'`;
	return `"${token.type}"`;
}

class Parser {
	#i = 0;
	readonly #tokens: Token[];
	/** Whether `finding/severity` may be read: only in the `if` of a resolution set. */
	readonly #finding: boolean;

	constructor(tokens: Token[], finding: boolean) {
		this.#tokens = tokens;
		this.#finding = finding;
	}

	#peek(): Token | undefined {
		return this.#tokens[this.#i];
	}

	#next(): Token | undefined {
		return this.#tokens[this.#i++];
	}

	#isWord(token: Token | undefined, ...words: string[]): token is { type: "word"; text: string } {
		return token?.type === "word" && words.includes(token.text);
	}

	end(): void {
		const token = this.#peek();
		if (token) throw new ConditionError(`expected AND or OR, found ${describe(token)}`);
	}

	expression(depth: number): Condition {
		const parts = [this.#term(depth)];
		let join: "AND" | "OR" | undefined;
		while (this.#isWord(this.#peek(), "AND", "OR")) {
			const word = (this.#next() as { text: "AND" | "OR" }).text;
			if (join !== undefined && join !== word) {
				throw new ConditionError("mixes AND and OR on one level; use parentheses to group them");
			}
			join = word;
			parts.push(this.#term(depth));
		}
		if (join === undefined) return parts[0]!;
		return { kind: join === "AND" ? "and" : "or", parts };
	}

	#term(depth: number): Condition {
		const token = this.#peek();
		if (token?.type === "(") {
			if (depth + 1 > MAX_CONDITION_DEPTH) {
				throw new ConditionError(`has more than ${MAX_CONDITION_DEPTH} levels of parentheses`);
			}
			this.#next();
			const inner = this.expression(depth + 1);
			const close = this.#next();
			if (close?.type !== ")") throw new ConditionError(`expected ")", found ${describe(close)}`);
			return inner;
		}
		if (this.#isWord(token, "true", "false")) {
			this.#next();
			return { kind: "const", value: token.text === "true" };
		}
		let quantifier: Quantifier | undefined;
		if (this.#isWord(token, "ANY", "ALL")) {
			quantifier = token.text as Quantifier;
			this.#next();
		}
		const factToken = this.#next();
		if (factToken?.type !== "word") throw new ConditionError(`expected a fact such as pr/files_changed, found ${describe(factToken)}`);
		let fact = factToken.text;
		// A call: the Classifier name, then its inputs in parentheses, then (for a custom Classifier) an output.
		let inputs: CallInputs | undefined;
		if (this.#peek()?.type === "(" && (fact === CODE_REVIEW || fact.startsWith(REPO_CLASSIFIER_PREFIX))) {
			if (fact.includes(".")) throw new ConditionError(`${fact}: write the inputs before the output, as repo/<name>(<input>=<value>).<output>`);
			inputs = this.#inputs(fact);
			const after = this.#peek();
			if (fact !== CODE_REVIEW && after?.type === "word" && after.text.startsWith(".")) {
				this.#next();
				fact += after.text;
			}
		}
		const opToken = this.#next();
		if (opToken?.type !== "op") throw new ConditionError(`expected =, !=, <, <=, > or >= after ${fact}, found ${describe(opToken)}`);
		const op = opToken.text;
		const equality = (): "=" | "!=" => {
			if (op !== "=" && op !== "!=") throw new ConditionError(`${fact} takes only = and !=`);
			return op;
		};
		const noQuantifier = () => {
			if (quantifier) throw new ConditionError(`ANY or ALL stands only before pr/authors and pr/approved_by, not before ${fact}`);
		};

		if ((COUNT_FACTS as readonly string[]).includes(fact)) {
			noQuantifier();
			const valueToken = this.#next();
			if (valueToken?.type === "word" && /^\d+$/.test(valueToken.text)) {
				return { kind: "count", fact: fact as CountFact, op, value: Number(valueToken.text) };
			}
			if (valueToken?.type === "word" && (COUNT_FACTS as readonly string[]).includes(valueToken.text)) {
				return { kind: "count", fact: fact as CountFact, op, value: valueToken.text as CountFact };
			}
			throw new ConditionError(`${fact} compares with a whole number or another count, not ${describe(valueToken)}`);
		}
		if (fact === "pr/authors" || fact === "pr/approved_by") {
			const eq = equality();
			if (fact === "pr/approved_by" && this.#isWord(this.#peek(), "empty")) {
				this.#next();
				if (quantifier) throw new ConditionError("pr/approved_by = empty takes no ANY or ALL");
				return { kind: "no-approver", op: eq };
			}
			if (!quantifier) throw new ConditionError(`${fact} holds several people: write ANY or ALL before it`);
			return { kind: "people", fact, quantifier, op: eq, list: this.#people(fact) };
		}
		if (fact === "pr/opened_by") {
			noQuantifier();
			return { kind: "opener", op: equality(), list: this.#people(fact) };
		}
		if (fact === "pr/base") {
			noQuantifier();
			const eq = equality();
			const patterns = this.#list((token) => {
				if (token?.type !== "quoted" || token.text.trim() === "") {
					throw new ConditionError(`pr/base compares with a branch pattern in single quotes, such as 'release/**', not ${describe(token)}`);
				}
				return token.text;
			});
			return { kind: "base", op: eq, patterns, matcher: compilePaths(patterns) };
		}
		if (fact === `${CODE_REVIEW}.severity` || fact === FINDING_SEVERITY) {
			noQuantifier();
			if (fact === FINDING_SEVERITY && !this.#finding) {
				throw new ConditionError(`${FINDING_SEVERITY} is read only in the if of a findings.resolution set`);
			}
			const valueToken = this.#next();
			const text = valueToken?.type === "word" || valueToken?.type === "quoted" ? valueToken.text.trim() : undefined;
			if (!(FINDING_SEVERITIES as readonly (string | undefined)[]).includes(text)) {
				throw new ConditionError(`${fact} is ${FINDING_SEVERITIES.join(", ").replace(/, (?=[^,]*$)/, " or ")}, not ${describe(valueToken)}`);
			}
			const value = text as FindingSeverity;
			return fact === FINDING_SEVERITY ? { kind: "finding-severity", op, value } : { kind: "code-review-severity", name: CODE_REVIEW, op, value };
		}
		if (fact === CODE_REVIEW) {
			noQuantifier();
			const eq = equality();
			const valueToken = this.#next();
			const text = valueToken?.type === "word" || valueToken?.type === "quoted" ? valueToken.text : undefined;
			if (text !== "pass" && text !== "fail") {
				throw new ConditionError(`${CODE_REVIEW} is pass or fail, not ${describe(valueToken)}`);
			}
			for (const [name, given] of Object.entries(inputs ?? {})) {
				if (name !== "level") throw new ConditionError(`${CODE_REVIEW} takes only the input level, not ${name}`);
				if (typeof given !== "string" || !(REVIEW_LEVELS as readonly string[]).includes(given)) {
					throw new ConditionError(`the level of ${CODE_REVIEW} is one of ${REVIEW_LEVELS.join(", ")}, not ${typeof given === "string" ? given : `[${given.join(", ")}]`}`);
				}
			}
			return { kind: "classifier", name: CODE_REVIEW, ...(inputs && { inputs }), op: eq, value: text };
		}
		if (fact === DIFF) {
			noQuantifier();
			const valueToken = this.#next();
			const text = valueToken?.type === "word" || valueToken?.type === "quoted" ? valueToken.text.trim() : undefined;
			if (!(DIFF_VALUES as readonly (string | undefined)[]).includes(text)) {
				throw new ConditionError(`${DIFF} is ${DIFF_VALUES.join(", ")} (least first), not ${describe(valueToken)}`);
			}
			return { kind: "diff", name: DIFF, op, value: text as DiffValue };
		}
		if (fact.startsWith(REPO_CLASSIFIER_PREFIX)) {
			noQuantifier();
			const ref = fact.slice(REPO_CLASSIFIER_PREFIX.length);
			const dot = ref.indexOf(".");
			const name = dot < 0 ? ref : ref.slice(0, dot);
			const output = dot < 0 ? undefined : ref.slice(dot + 1);
			if (!CLASSIFIER_NAME.test(name)) {
				throw new ConditionError(`${fact} names no Classifier: a name has lower-case letters, digits and _, at most 64`);
			}
			if (output !== undefined && !OUTPUT_WORD.test(output)) throw new ConditionError(`${fact} names no output after the dot`);
			const valueToken = this.#next();
			const text = valueToken?.type === "word" || valueToken?.type === "quoted" ? valueToken.text.trim() : undefined;
			if (!text) throw new ConditionError(`${fact} compares with a word or a whole number, not ${describe(valueToken)}`);
			const full = `${REPO_CLASSIFIER_PREFIX}${name}`;
			if (output === "severity") {
				if (!(FINDING_SEVERITIES as readonly string[]).includes(text)) {
					throw new ConditionError(`${fact} is ${FINDING_SEVERITIES.join(", ").replace(/, (?=[^,]*$)/, " or ")}, not ${describe(valueToken)}`);
				}
				return { kind: "repo-severity", name: full, ...(inputs && { inputs }), op, value: text as FindingSeverity };
			}
			if (text === "error" || text === "incomplete") {
				if (op !== "=") throw new ConditionError(`${full} ${text} takes only =`);
				if (output !== undefined) throw new ConditionError(`${text} is how the whole run of ${full} ended: write ${full} = ${text}`);
				return { kind: "no-result", name: full, ...(inputs && { inputs }), value: text };
			}
			return { kind: "repo", name: full, ...(inputs && { inputs }), ...(output !== undefined && { output }), op, value: text };
		}
		throw new ConditionError(
			`${fact} is an unknown fact (known: ${[...COUNT_FACTS, "pr/authors", "pr/approved_by", "pr/opened_by", "pr/base", CODE_REVIEW, `${CODE_REVIEW}.severity`, DIFF, "repo/<name>", "repo/<name>.severity", ...(this.#finding ? [FINDING_SEVERITY] : [])].join(", ")})`,
		);
	}

	/** The inputs of a call: `(<input>=<value>, ...)`. A value is a word, a whole number, or a list of words in brackets. */
	#inputs(fact: string): CallInputs {
		this.#next();
		const inputs: Record<string, InputValue> = {};
		for (;;) {
			const nameToken = this.#next();
			if (nameToken?.type !== "word" || !OUTPUT_WORD.test(nameToken.text)) {
				throw new ConditionError(`${fact}(...) takes inputs as <input>=<value>, not ${describe(nameToken)}`);
			}
			const name = nameToken.text;
			const eq = this.#next();
			if (eq?.type !== "op" || eq.text !== "=") throw new ConditionError(`expected = after the input ${name} of ${fact}, found ${describe(eq)}`);
			if (Object.hasOwn(inputs, name)) throw new ConditionError(`${fact} gives the input ${name} twice`);
			const listed = this.#peek()?.type === "[";
			const values = this.#list((token) => {
				const text = token?.type === "word" || token?.type === "quoted" ? token.text.trim() : undefined;
				if (text === undefined || !(OUTPUT_WORD.test(text) || /^-?\d+$/.test(text))) {
					throw new ConditionError(`the input ${name} of ${fact} takes a word or a whole number, not ${describe(token)}`);
				}
				return text;
			});
			inputs[name] = listed ? values : values[0]!;
			const next = this.#next();
			if (next?.type === ")") return inputs;
			if (next?.type !== ",") throw new ConditionError(`expected "," or ")" in the inputs of ${fact}, found ${describe(next)}`);
		}
	}

	/** One value, or a list of values in brackets. */
	#list<T>(read: (token: Token | undefined) => T): T[] {
		if (this.#peek()?.type !== "[") return [read(this.#next())];
		this.#next();
		const items: T[] = [read(this.#next())];
		while (this.#peek()?.type === ",") {
			this.#next();
			items.push(read(this.#next()));
		}
		const close = this.#next();
		if (close?.type !== "]") throw new ConditionError(`expected "]" or ",", found ${describe(close)}`);
		return items;
	}

	#people(fact: string): PeopleEntry[] {
		return this.#list((token) => {
			const text = token?.type === "word" || token?.type === "quoted" ? token.text.trim() : undefined;
			const entry = text === undefined ? undefined : parsePeopleEntry(text);
			if (!entry) {
				throw new ConditionError(
					`${fact} compares with a People list entry (humans, bots, everyone, nobody, a login, org/team, bot:<name>, pr/authors, pr/opened_by), not ${describe(token)}`,
				);
			}
			return entry;
		});
	}
}

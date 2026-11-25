// Rule conditions: the `if` of a Rule or an override. A condition is `true`, `false`, or a text such as
// `"pr/files_changed <= 3 AND ALL pr/authors = acme/payments"`. It compares facts of the pull request and of the Rule,
// and Classifier results, with =, !=, <, <=, > and >=, joined with AND or OR (one kind on each level, parentheses to
// mix). ANY or ALL stands before the facts that hold several people. A condition is true, false, or has no answer yet
// because a Classifier it reads is still running (`pending`) or ended with no result (`error`).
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
export const CLASSIFIERS = [CODE_REVIEW] as const;
export type ClassifierName = (typeof CLASSIFIERS)[number];
/** A Classifier result as a condition reads it. `pending`: the run has not ended. `error`: it ended with no result. */
export type ClassifierValue = "pass" | "fail" | "pending" | "error";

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
	| { readonly kind: "classifier"; readonly name: ClassifierName; readonly op: "=" | "!="; readonly value: "pass" | "fail" };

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
	classifier(name: ClassifierName): Promise<ClassifierValue>;
}

/** The value of a condition: true, false, or no answer because a Classifier is running or had no result. */
export type Truth = "true" | "false" | "pending" | "error";

/** Parse the `if` of a Rule or an override, as YAML gives it. */
export function parseCondition(value: unknown): ConditionResult {
	if (typeof value === "boolean") return { ok: true, condition: { kind: "const", value } };
	if (typeof value !== "string" || value.trim() === "") return { ok: false, error: "must be true, false or a condition text" };
	if (value.length > MAX_CONDITION_CHARS) {
		return { ok: false, error: `is ${value.length} characters long; a condition may be at most ${MAX_CONDITION_CHARS} characters` };
	}
	try {
		const parser = new Parser(tokenize(value));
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
	if (condition.kind === "classifier") return true;
	if (condition.kind === "and" || condition.kind === "or") return condition.parts.some(readsClassifier);
	return false;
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
			const value = await facts.classifier(condition.name);
			if (value === "pending" || value === "error") return value;
			return truth((value === condition.value) === (condition.op === "="));
		}
	}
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

	constructor(tokens: Token[]) {
		this.#tokens = tokens;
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
		const fact = factToken.text;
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
		if (fact === CODE_REVIEW) {
			noQuantifier();
			const eq = equality();
			const valueToken = this.#next();
			const text = valueToken?.type === "word" || valueToken?.type === "quoted" ? valueToken.text : undefined;
			if (text !== "pass" && text !== "fail") {
				throw new ConditionError(`${CODE_REVIEW} is pass or fail, not ${describe(valueToken)}`);
			}
			return { kind: "classifier", name: CODE_REVIEW, op: eq, value: text };
		}
		if (fact.startsWith("repo/")) {
			throw new ConditionError(`reads ${fact}, but custom Classifiers are not supported in this version of Open Ship`);
		}
		throw new ConditionError(
			`${fact} is an unknown fact (known: ${[...COUNT_FACTS, "pr/authors", "pr/approved_by", "pr/opened_by", "pr/base", CODE_REVIEW].join(", ")})`,
		);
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
					`${fact} compares with a People list entry (humans, bots, everyone, a login, org/team, bot:<name>, pr/authors, pr/opened_by), not ${describe(token)}`,
				);
			}
			return entry;
		});
	}
}

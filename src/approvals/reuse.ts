// Reuse after a push: a Rule's `reuse` can keep the approvals and Classifier answers of the last head commit that
// Approvals evaluated, and the built-in Diff Classifier `open-ship/diff` says how the push changed the diff. Each
// evaluation records its head commit, and what counted on it, for the next push.
import { createHash } from "node:crypto";
import type { Json, RunContext } from "../durable/durable.ts";
import type { PullRequestRef } from "../forge/forge.ts";
import type { ClassifierDefinition, LoadedClassifier } from "./classifiers.ts";
import { callName, type ClassifierValue, DIFF, diffAnswer, type DiffValue, REPO_CLASSIFIER_PREFIX, callText } from "./conditions.ts";
import type { CheckResult, EarlierHead, Person } from "./evaluate.ts";
import type { KeptApprovals } from "./outcome.ts";
import { pullRequestKey } from "./records.ts";

/** The last head commit that Approvals evaluated on a pull request, as `open-ship/diff` compares it. */
export type HeadRecord = {
	sha: string;
	/** A hash of the lines that the diff adds and removes. */
	lines: string;
	/** The diff, for the Diff Classifier; `null` past `MAX_KEPT_DIFF` characters. */
	diff: string | null;
};

/**
 * What counted on a head commit, for `reuse` after the next push: the IDs of the approving reviews (Open Ship's own
 * too) and of the `@open-ship approve` comments, and the Classifier answers that conditions read.
 */
export type HeldRecord = {
	reviews: number[];
	comments: string[];
	answers: Record<string, { value: ClassifierValue & Json; hash?: string }>;
};

/** The IDs of the approving reviews and `@open-ship approve` comments that count on a head commit. */
export type Approvals = { reviews: number[]; comments: string[] };

/** The head commit of an evaluation, and the head commit evaluated before it (`null` on the first one). */
export interface TrackedHead {
	readonly previous: HeadRecord | null;
	/** A hash of the lines that the diff of the head commit adds and removes. */
	readonly lines: string;
}

/** The longest diff that Open Ship keeps to compare with the next push. A longer one is `different` from any other. */
const MAX_KEPT_DIFF = 200_000;
/** The budget of one Diff Classifier run: seconds and US dollars. */
const DIFF_BUDGET = { timeSeconds: 600, costUsd: 2 };

/**
 * Record the head commit as the last one evaluated, and return the head commit evaluated before it: what
 * `open-ship/diff` compares with and `reuse` keeps from.
 */
export async function trackHead(run: RunContext, ref: PullRequestRef, headSha: string, diff: string): Promise<TrackedHead> {
	const key = pullRequestKey(ref);
	const lines = changedLines(diff);
	const last = (await run.readRecord(`${key}/evaluated`)) as HeadRecord | null;
	if (last?.sha !== headSha) {
		if (last) await run.writeRecord(`${key}/previous/${headSha}`, last);
		await run.writeRecord(`${key}/evaluated`, { sha: headSha, lines, diff: diff.length <= MAX_KEPT_DIFF ? diff : null });
	}
	return { previous: (await run.readRecord(`${key}/previous/${headSha}`)) as HeadRecord | null, lines };
}

/** What counted on the earlier head commit; `null` on the first head commit or when nothing was recorded. */
export async function readHeld(run: RunContext, ref: PullRequestRef, previous: HeadRecord | null): Promise<HeldRecord | null> {
	return previous === null ? null : ((await run.readRecord(heldKey(ref, previous.sha))) as HeldRecord | null);
}

/**
 * The earlier head commit as `reuse` reads it: the approvals that counted there (`approvers`), and the Classifier
 * answers. No answer is kept on an unvouched fork commit, or for a Classifier whose definition changed.
 */
export function earlierHead(
	previous: HeadRecord | null,
	held: HeldRecord | null,
	approvers: Person[],
	vouched: boolean,
	loaded: ReadonlyMap<string, LoadedClassifier>,
): EarlierHead | undefined {
	if (previous === null) return undefined;
	return {
		sha: previous.sha,
		approvers,
		classifier(name, inputs) {
			const answer = vouched ? held?.answers[callText(name, inputs)] : undefined;
			if (!answer) return undefined;
			// A changed Classifier definition keeps no earlier answer.
			if (name.startsWith(REPO_CLASSIFIER_PREFIX)) {
				const found = loaded.get(name);
				if (found?.kind !== "ok" || found.definition.hash !== answer.hash) return undefined;
			}
			return answer.value;
		},
	};
}

/**
 * What `reuse` keeps of Open Ship's own earlier approvals after this result, and the record of what counts on the head
 * commit (the approvals of `head`, and the kept ones of `earlier`) for the next push.
 */
export function keptApprovals(
	run: RunContext,
	ref: PullRequestRef,
	headSha: string,
	result: CheckResult,
	held: HeldRecord | null,
	approvals: { readonly head: Approvals; readonly earlier: Approvals },
	loaded: ReadonlyMap<string, LoadedClassifier>,
): KeptApprovals {
	const keep = result.approve && result.kept?.seats === "all" ? new Set(held?.reviews ?? []) : new Set<number>();
	// While the keep waits on a Classifier, Open Ship's earlier approval is neither dismissed nor counted.
	const hold = result.kept?.waiting === true ? new Set(held?.reviews ?? []) : new Set<number>();
	const kept = result.kept && result.kept.seats !== "none";
	const heldNow: HeldRecord = {
		reviews: [...approvals.head.reviews, ...(kept ? approvals.earlier.reviews : [])],
		comments: [...approvals.head.comments, ...(kept ? approvals.earlier.comments : [])],
		answers: heldAnswers(result, loaded),
	};
	return {
		keep,
		hold,
		record: async (standing) => {
			await run.writeRecord(heldKey(ref, headSha), { ...heldNow, reviews: [...heldNow.reviews, ...standing] } as Json);
		},
	};
}

/** The record of what counted on a head commit, for `reuse` after the next push. */
function heldKey(ref: PullRequestRef, headSha: string): string {
	return `${pullRequestKey(ref)}/held/${headSha.toLowerCase()}`;
}

/**
 * The answer of `open-ship/diff` for the head commit: `trivial` when the same lines are added and removed as on the
 * earlier head commit, with no model call; otherwise the Diff Classifier run's answer. With no earlier head commit, or
 * an earlier diff too long to keep, the change is `different`.
 */
export async function readDiff(
	previous: HeadRecord | null,
	lines: string,
	run: (definition: ClassifierDefinition) => Promise<ClassifierValue>,
): Promise<ClassifierValue> {
	if (previous === null) return diffAnswer("different");
	if (previous.lines === lines) return diffAnswer("trivial");
	if (previous.diff === null) return diffAnswer("different");
	const value = await run(diffDefinition(previous as HeadRecord & { diff: string }));
	if (typeof value !== "object") return value;
	if (!("outputs" in value)) return "incomplete";
	const answer = value.outputs.diff;
	// A Diff Classifier answer gets old from the time its run answered; `trivial` needs no model and never gets old.
	return answer?.type === "criteria" ? diffAnswer(answer.value as DiffValue, value.payerLine, value.answeredAt) : "incomplete";
}

/** The Diff Classifier as a Classifier definition: the `classifier` Model role compares the earlier diff with the new one. */
function diffDefinition(previous: HeadRecord & { diff: string }): ClassifierDefinition {
	const prompt = [
		"Compare two diffs of the same pull request: the diff of the head commit that was evaluated before (below), and the diff of the new head commit (after it).",
		"same_intent: the new diff makes the same change as the earlier one. Examples: a rebase or a merge of the base branch, a resolved conflict, a rename, or a change to comments or formatting that does not change what the code does.",
		"different: the new diff changes what the code does, adds or removes a change, or you cannot tell.",
		"",
		`Earlier diff (head commit ${previous.sha}):`,
		"```diff",
		previous.diff,
		"```",
	].join("\n");
	return {
		name: DIFF,
		description: "Does the new head commit make the same change as the earlier one?",
		model: "classifier",
		prompt,
		outputs: { diff: { type: "criteria", values: ["same_intent", "different"] } },
		budget: DIFF_BUDGET,
		tools: [],
		hash: createHash("sha256").update(previous.sha).update("\0").update(previous.diff).digest("hex").slice(0, 12),
	};
}

/**
 * A hash of the lines that a diff adds and removes, per file. Index lines, hunk line numbers and context lines are left
 * out, so a clean rebase gives the same hash. A binary file has no lines, so its new blob counts instead.
 */
function changedLines(diff: string): string {
	const kept: string[] = [];
	let blob = "";
	for (const line of diff.split("\n")) {
		if (line.startsWith("index ")) blob = line.split(" ")[1]?.split("..")[1] ?? "";
		else if (line.startsWith("Binary files ")) kept.push(`${line} ${blob}`);
		else if (/^(diff --git |old mode |new mode |new file mode |deleted file mode |rename from |rename to |[-+\\])/.test(line)) kept.push(line);
	}
	return createHash("sha256").update(kept.join("\n")).digest("hex");
}

/** The Classifier answers that conditions read on a head commit, the kept ones too, for the next push to keep. */
function heldAnswers(result: CheckResult, loaded: ReadonlyMap<string, LoadedClassifier>): HeldRecord["answers"] {
	const answers: HeldRecord["answers"] = {};
	for (const [call, value] of [...result.classifiers, ...(result.kept?.classifiers ?? [])]) {
		if (call === DIFF || (typeof value !== "object" && value !== "pass" && value !== "fail")) continue;
		const found = loaded.get(callName(call));
		answers[call] = { value: value as ClassifierValue & Json, ...(found?.kind === "ok" && { hash: found.definition.hash }) };
	}
	return answers;
}


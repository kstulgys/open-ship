// What an Approvals evaluation starts after it wrote its result: a later evaluation when a `max_age` makes a result too
// old, with no event needed, and a wake of the Steward session of the pull request when the Check waits on something
// the Steward can work on. Only Enforce mode wakes the Steward.
import type { PullRequestRef } from "../forge/forge.ts";
import type { ClassifierWork, StewardEvent } from "../steward/steward.ts";
import type { ApprovalsRequest } from "./approvals.ts";
import type { ClassifierDefinition, LoadedClassifier } from "./classifiers.ts";
import { hasOpenImportantFinding } from "./code-review.ts";
import { type AnswerValue, callName, callText, type ClassifierAnswer, CODE_REVIEW, REPO_CLASSIFIER_PREFIX } from "./conditions.ts";
import { type CheckResult, classifierText, evaluatePolicy, type PullRequestFacts } from "./evaluate.ts";
import type { PlacedPolicy, PolicyMode } from "./policy.ts";
import { pullRequestKey } from "./records.ts";

/** What the Steward session of the pull request can work on to change the Check result. */
export interface StewardWork {
	/** An open Important Finding holds the Check: a passing `open-ship/code_review` would change its result. */
	readonly findings: boolean;
	/** The custom Classifiers whose answer holds the Check. */
	readonly classifiers: readonly ClassifierWork[];
}

export const NO_STEWARD_WORK: StewardWork = { findings: false, classifiers: [] };

export interface WakeOptions {
	/** Start an Approvals Run, as an event would: here, for this pull request at a later time. */
	readonly evaluate?: (request: ApprovalsRequest) => Promise<unknown>;
	/** Send an event to the running Steward session of a pull request, if one runs. */
	readonly wakeSteward?: (pr: PullRequestRef, requestId: string, event: StewardEvent) => Promise<unknown>;
}

/**
 * After the result of the head commit is written: evaluate again when the next result gets too old for its `max_age`,
 * and wake the Steward session for its `work`. The Steward wakes once per head commit, however often the Policy is
 * evaluated: it finds the open Important Findings itself and skips the ones it already worked on.
 */
export async function wakeAfterResult(options: WakeOptions, ref: PullRequestRef, headSha: string, result: CheckResult, work: StewardWork): Promise<void> {
	const key = pullRequestKey(ref);
	if (result.expiresAt !== undefined) {
		const wakeAt = result.expiresAt;
		await options.evaluate?.({ repo: ref.repo, number: ref.number, headSha, deliveryId: `max-age/${key}/${headSha}/${wakeAt}`, wakeAt });
	}
	if (work.findings) await options.wakeSteward?.(ref, `${key}/approvals-wake/${headSha}`, { type: "look" });
	if (work.classifiers.length > 0) {
		await options.wakeSteward?.(ref, `${key}/approvals-wake/${headSha}/classifiers`, { type: "look", classifiers: [...work.classifiers] });
	}
}

/**
 * What the Steward can work on in Enforce mode when the Check does not pass: the open Important Findings, when the
 * evaluation read `open-ship/code_review` (`readCodeReview`) and a passing Review would change the result; and each
 * custom Classifier whose answer holds the Check.
 */
export async function stewardWork(
	mode: PolicyMode,
	policies: readonly PlacedPolicy[],
	facts: PullRequestFacts,
	result: CheckResult,
	loaded: ReadonlyMap<string, LoadedClassifier>,
	headSha: string,
	readCodeReview: boolean,
): Promise<StewardWork> {
	if (mode !== "enforce" || result.conclusion === "success") return NO_STEWARD_WORK;
	let findings = false;
	// Every call of `open-ship/code_review` reads the same Review, whatever level it asks for.
	const reviewOpen = [...result.classifiers].some(([call, value]) => callName(call) === CODE_REVIEW && hasOpenImportantFinding(value));
	if (readCodeReview && reviewOpen) {
		// The Check waits on an open Important Finding when a passing Review would change its result.
		const passing = await evaluatePolicy(policies, {
			...facts,
			classifier: async (name, inputs) => (name === CODE_REVIEW ? "pass" : facts.classifier(name, inputs)),
		});
		findings = passing.title !== result.title || passing.conclusion !== result.conclusion;
	}
	return { findings, classifiers: await blockingClassifiers(policies, facts, result, loaded, headSha) };
}

/**
 * The custom Classifiers whose answer holds the Check: another answer would bring the Check nearer to a pass (see
 * `nearerToPass`). Each other answer is tried with the other Classifier results as they are, so the trial starts no
 * Classifier run.
 */
async function blockingClassifiers(
	policies: readonly PlacedPolicy[],
	facts: PullRequestFacts,
	result: CheckResult,
	loaded: ReadonlyMap<string, LoadedClassifier>,
	headSha: string,
): Promise<ClassifierWork[]> {
	const blocking: ClassifierWork[] = [];
	for (const [call, value] of result.classifiers) {
		const found = loaded.get(callName(call));
		if (!call.startsWith(REPO_CLASSIFIER_PREFIX) || typeof value !== "object" || !("outputs" in value) || found?.kind !== "ok") continue;
		for (const other of otherAnswers(found.definition, value)) {
			const trial = await evaluatePolicy(policies, {
				...facts,
				classifier: async (n, inputs) => {
					const text = callText(n, inputs);
					return text === call ? other : (result.classifiers.get(text) ?? "pending");
				},
			});
			if (nearerToPass(trial, result)) {
				blocking.push({ name: call, question: found.definition.description, answer: classifierText(value), headSha });
				break;
			}
		}
	}
	return blocking;
}

/**
 * Whether `trial` is nearer to a pass than `current`: it passes where `current` does not, it does not fail where
 * `current` fails, or both wait on people and `trial` waits on fewer Seats. A trial that reads a Classifier that
 * `current` never read waits on it, because the trial starts no run: it then counts the Seats of the Verdicts that
 * hold until that Classifier answers.
 */
function nearerToPass(trial: CheckResult, current: CheckResult): boolean {
	if (current.conclusion === "success") return false;
	if (trial.conclusion === "success") return true;
	if (current.conclusion === "failure") return trial.conclusion !== "failure";
	if (waitingOn(current).length > 0 || waitingOn(trial).some((call) => current.classifiers.has(call))) return false;
	return trial.openSeats !== undefined && current.openSeats !== undefined && trial.openSeats < current.openSeats;
}

/** The Classifier calls that a result waits on. */
function waitingOn(result: CheckResult): string[] {
	return [...result.classifiers].filter(([, value]) => value === "pending" || value === "unvouched").map(([call]) => call);
}

/** Each answer that differs from `answer` in one output: every other word, or the ends of a numeric range. */
function otherAnswers(definition: ClassifierDefinition, answer: ClassifierAnswer): ClassifierAnswer[] {
	const others: ClassifierAnswer[] = [];
	for (const [output, current] of Object.entries(answer.outputs)) {
		const def = definition.outputs[output];
		if (!def) continue;
		const values: AnswerValue[] =
			current.type === "numeric"
				? def.type === "numeric"
					? [def.min, def.max].filter((v) => v !== current.value).map((v) => ({ type: "numeric", value: v }))
					: []
				: current.values.filter((v) => v !== current.value).map((v) => ({ ...current, value: v }));
		for (const value of values) others.push({ ...answer, outputs: { ...answer.outputs, [output]: value } });
	}
	return others;
}

// The Classifier calls of one Approvals evaluation. Each call is asked once per evaluation, however often a condition
// or a trial reads it. A custom Classifier call reads the stored result of its run, or starts the run: at once in a
// Policy with `run: parallel`, one at a time otherwise. `open-ship/code_review` reads the Review of the head commit,
// and `open-ship/diff` compares the diff with the earlier head commit. On a fork pull request, no Classifier answer
// counts until a maintainer vouches for the head commit.
import type { RunContext } from "../durable/durable.ts";
import type { DiffFile } from "../forge/diff.ts";
import { canWrite, type Forge, openerOf, type PullRequest, type PullRequestRef } from "../forge/forge.ts";
import { REVIEW_LEVELS, type ReviewLevel } from "../instance-config/instance-config.ts";
import { withoutSecrets } from "../shared/errors.ts";
import {
	answerOf,
	type ClassifierDefinition,
	type ClassifierFindingState,
	type ClassifierRequest,
	type ClassifierResult,
	classifierFindingsKey,
	classifierResultKey,
	classifierRunName,
	type LoadedClassifier,
	openClassifierFindings,
	type PostingTool,
	policyCalls,
	resolveCall,
	type RunInputs,
} from "./classifiers.ts";
import { readPullRequestFindings, readReviewOfHead } from "../review/result.ts";
import { type CodeReviewResult, readCodeReview, type RequestReview } from "./code-review.ts";
import { classifierRound, isVouched, readResolutions } from "./commands.ts";
import {
	type CallInputs,
	type ClassifierName,
	classifierReads,
	type ClassifierValue,
	callText,
	CODE_REVIEW,
	DIFF,
	REPO_CLASSIFIER_PREFIX,
} from "./conditions.ts";
import { overrideReuse, type PlacedPolicy, type PolicyMode, reuseCondition, ruleConditions } from "./policy.ts";
import { pullRequestKey } from "./records.ts";
import { readDiff, type TrackedHead } from "./reuse.ts";
import { type CountingRule, surelyApplies, walkRuleReach } from "./rule-reach.ts";

export interface EvaluationClassifiers {
	/** Whether Classifier answers count: false on a fork pull request whose head commit no maintainer vouched for. */
	readonly vouched: boolean;
	/** The result of a Classifier call on the head commit. A call that has no result yet starts its run. */
	classifier(name: ClassifierName, inputs?: CallInputs): Promise<ClassifierValue>;
	/** Why a Classifier call (as `callText` writes it) has no result, as its run stored it. */
	reason(call: string): string | undefined;
	/** Whether this evaluation read `open-ship/code_review`. */
	askedCodeReview(): boolean;
	/** Ask each custom Classifier call that starts at once (`run: parallel`), before the Policy reads any. */
	startParallel(): Promise<void>;
}

export interface EvaluationContext {
	readonly forge: Forge;
	readonly run: RunContext;
	readonly ref: PullRequestRef;
	readonly pr: PullRequest;
	readonly mode: PolicyMode;
	readonly policies: readonly PlacedPolicy[];
	readonly files: readonly DiffFile[];
	readonly head: TrackedHead;
	/** The custom Classifiers that the Policies read, from the default branch. */
	readonly loaded: ReadonlyMap<string, LoadedClassifier>;
	readonly requestReview: RequestReview;
	/** Start a custom Classifier run; false when none can start (for example at a Spend limit). */
	readonly startClassifier?: (request: ClassifierRequest) => Promise<boolean>;
}

export async function evaluationClassifiers(context: EvaluationContext): Promise<EvaluationClassifiers> {
	const { forge, run, ref, pr, mode, policies, files, head, loaded, requestReview, startClassifier } = context;
	const { repo } = ref;
	// On a fork pull request, no Classifier answer counts until a maintainer vouches for the head commit.
	const fork = pr.headRepo.toLowerCase() !== `${repo.owner}/${repo.name}`.toLowerCase();
	const vouched = !fork || (await isVouched(run, ref, pr.headSha));
	const round = await classifierRound(run, ref, pr.headSha);
	let codeReview: Promise<CodeReviewResult> | undefined;
	/** Why a custom Classifier run ended with no result, as it stored it, for the summary. */
	const reasons = new Map<string, string>();
	// The Rules that can count, before Open Ship reads a condition: a nearer Rule takes a file away from a Rule only when
	// it surely applies (a Verdict and no `if`). A Rule that a nearer Rule replaces only on a condition can still count,
	// so that its runs do not start late when the condition is false.
	const counting = await walkRuleReach(policies, mode, files, surelyApplies);
	// The calls of the Rules that can count merge before any run starts.
	const calls = policyCalls(counting.map(({ rule }) => rule));
	// The custom Classifiers of the Rules that can count in Policies with `run: parallel` start at once; the others one
	// at a time.
	const parallel = {
		calls: callsThatStartAtOnce(counting, head.previous !== null),
		all: policies.every((p) => p.policy.run === "parallel"),
	};
	const startsAtOnce = new Set(parallel.calls.map((call) => call.name));
	// The Review level is the deepest that a call of `open-ship/code_review` asks for; none when no call names one.
	const levels = (calls.get(CODE_REVIEW) ?? []).map((call) => call?.level).filter((l) => typeof l === "string") as ReviewLevel[];
	const reviewLevel = levels.length === 0 ? undefined : REVIEW_LEVELS[Math.max(...levels.map((l) => REVIEW_LEVELS.indexOf(l)))];
	/** The custom Classifier runs started on this head commit; with `run: sequential`, one runs at a time. */
	const startedKey = `${pullRequestKey(ref)}/classifier-runs/${pr.headSha.toLowerCase()}`;
	const oneRuns = async () => {
		for (const name of ((await run.readRecord(startedKey)) ?? []) as string[]) {
			if ((await run.readRecord(classifierResultKey(name))) === null) return true;
		}
		return false;
	};
	/** One read of each run: calls whose inputs merge into the same run share it. */
	const runs = new Map<string, Promise<{ value: ClassifierValue; reason?: string }>>();
	/** Read a Classifier run's stored result, or start the run. */
	const readRun = async (
		definition: ClassifierDefinition,
		runName: string,
		inputs: RunInputs,
		atOnce: boolean,
	): Promise<{ value: ClassifierValue; reason?: string }> => {
		const stored = (await run.readRecord(classifierResultKey(runName))) as ClassifierResult | null;
		if (stored) {
			const reason = stored.status !== "answered" ? withoutSecrets(stored.reason.split("\n")[0]!.trim()) : undefined;
			if (stored.status !== "answered" || stored.findingsTool !== true) return { value: answerOf(definition, stored), ...(reason !== undefined && { reason }) };
			// A run that could post Findings: Rules read the Classifier's open Findings, as they are now.
			const posted = (await run.readRecord(classifierFindingsKey(ref, definition.name, inputs))) as ClassifierFindingState[] | null;
			return { value: answerOf(definition, stored, openClassifierFindings(posted, await readResolutions(run, ref))) };
		}
		// The next Classifier starts when the one that runs stored its result, which evaluates the Policy again.
		if (!atOnce && (await oneRuns())) return { value: "pending" };
		const started = await (startClassifier?.({
			pr: ref,
			headSha: pr.headSha,
			title: pr.title,
			body: pr.body,
			baseRef: pr.baseRef,
			definition,
			...(Object.keys(inputs).length > 0 && { inputs }),
			round,
			payer: openerOf(pr),
			post: await postingTools(definition),
		}) ?? Promise.resolve(false));
		if (!started) return { value: "error" };
		await run.updateRecord(startedKey, (value) => {
			const names = (value ?? []) as string[];
			return names.includes(runName) ? names : [...names, runName];
		});
		return { value: "pending" };
	};
	/**
	 * The tools with which a Classifier run may post on the pull request. Outside text must not make Open Ship post:
	 * none on a fork pull request or for an author without write access. Observe mode keeps only `findings`.
	 */
	const postingTools = async (definition: ClassifierDefinition): Promise<PostingTool[]> => {
		const wanted = definition.tools.filter((t): t is PostingTool => t !== "code");
		if (wanted.length === 0 || fork || !canWrite(await forge.getPermission(repo, pr.author))) return [];
		return mode === "observe" ? wanted.filter((t) => t === "findings") : wanted;
	};
	/** The run that a call reads: calls of the same Classifier whose inputs merge share one run. */
	const runClassifier = async (name: ClassifierName, definition: ClassifierDefinition, inputs?: CallInputs): Promise<ClassifierValue> => {
		const runInputs = name === DIFF ? {} : resolveCall(definition, calls.get(name) ?? [], inputs);
		const runName = classifierRunName(ref, definition.name, pr.headSha, definition.hash, round, runInputs);
		let read = runs.get(runName);
		// The built-in Diff Classifier never waits in the queue of `run: sequential`.
		if (!read) runs.set(runName, (read = readRun(definition, runName, runInputs, parallel.all || startsAtOnce.has(name) || name === DIFF)));
		const { value, reason } = await read;
		if (reason !== undefined) reasons.set(callText(name, inputs), reason);
		return value;
	};
	const asked = new Map<string, Promise<ClassifierValue>>();
	// Each Classifier call is asked once per evaluation, however often a condition or a trial reads it.
	const classifier = (name: ClassifierName, inputs?: CallInputs): Promise<ClassifierValue> => {
		const call = callText(name, inputs);
		let value = asked.get(call);
		if (!value) asked.set(call, (value = ask(name, inputs)));
		return value;
	};
	const ask = async (name: ClassifierName, inputs?: CallInputs): Promise<ClassifierValue> => {
		if (!vouched) return "unvouched";
		if (name === CODE_REVIEW) {
			const resolutions = await readResolutions(run, ref);
			codeReview ??= readCodeReview(
				ref,
				pr.headSha,
				{
					review: () => readReviewOfHead(forge, (key) => run.readRecord(key), ref, pr.headSha),
					findings: () => readPullRequestFindings(forge, ref, pr.headSha),
				},
				requestReview,
				resolutions,
				reviewLevel,
			);
			return (await codeReview).value;
		}
		if (name === DIFF) return readDiff(head.previous, head.lines, (definition) => runClassifier(name, definition));
		const found = loaded.get(name);
		if (found?.kind !== "ok") return "error";
		return runClassifier(name, found.definition, inputs);
	};
	return {
		vouched,
		classifier,
		reason: (call) => reasons.get(call),
		askedCodeReview: () => codeReview !== undefined,
		async startParallel() {
			for (const call of parallel.calls) await classifier(call.name, call.inputs);
		},
	};
}

/**
 * The custom Classifier calls (`repo/<name>`, with their inputs) that start at once: in each Policy with
 * `run: parallel`, the calls of each Rule that can count, in its conditions and as advisory. With an earlier head
 * commit (`earlier`), a Classifier whose answer the Rule's `reuse` can keep is left out: it is asked only when the keep
 * is decided.
 */
function callsThatStartAtOnce(counting: readonly CountingRule[], earlier = false): ClassifierCall[] {
	const calls = new Map<string, ClassifierCall>();
	const add = (name: ClassifierName, inputs?: CallInputs) => calls.set(callText(name, inputs), { name, ...(inputs && { inputs }) });
	for (const { rule, policy } of counting) {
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

/** A Classifier call: the Classifier name and the inputs that the call gives. */
interface ClassifierCall {
	readonly name: ClassifierName;
	readonly inputs?: CallInputs;
}

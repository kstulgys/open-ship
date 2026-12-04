// The typed state of a Steward session: what the session works on between its steps, the events that wake it, and
// what a round keeps for its tools. The StewardSession aggregate holds it (`src/program/steward-session.ts`); the
// Steward engine reads and changes it in its steps. The functions here are pure. The Domain prover does not read them:
// the rules of the aggregate do not depend on what they return.
import * as Schema from "effect/Schema";

const Head = Schema.Struct({ ref: Schema.String, sha: Schema.String });

/** A merge conflict between the head commit and the base branch at `baseSha`. */
export const Conflict = Schema.Struct({ baseRef: Schema.String, baseSha: Schema.String, headSha: Schema.String });
export type Conflict = typeof Conflict.Type;

/** A failing check. `jobId`: the GitHub Actions job that ran the check, which `rerun_failed_job` can run again. */
export const Failure = Schema.Struct({ name: Schema.String, summary: Schema.String, log: Schema.String, jobId: Schema.optional(Schema.Number) });
export type Failure = typeof Failure.Type;

const ReviewCommentFields = {
	id: Schema.Number,
	/** The first comment of its thread: the Forge takes replies to that one. */
	replyTo: Schema.Number,
	author: Schema.String,
	body: Schema.String,
	path: Schema.String,
	line: Schema.NullOr(Schema.Number),
	/** From a bot that `steward.bots` lists: the round pushes a fix when one fits and never replies. A review has the path "". */
	bot: Schema.optional(Schema.Boolean),
};

/** A person's review comment that the next round answers, or a comment or review from a bot that `steward.bots` lists. */
export const ReviewCommentWork = Schema.Struct(ReviewCommentFields);
export type ReviewCommentWork = typeof ReviewCommentWork.Type;

/** A custom Classifier whose answer holds the Approvals Check of a head commit, which the next round may change. */
export const ClassifierWork = Schema.Struct({
	/** As a Rule reads it, such as `repo/has_tests`. */
	name: Schema.String,
	/** The description of the Classifier. */
	question: Schema.String,
	/** The answer, such as `has_tests = no`. */
	answer: Schema.String,
	headSha: Schema.String,
});
export type ClassifierWork = typeof ClassifierWork.Type;

/**
 * An Important Finding that a Review posted, which the next round fixes: an open thread, or a Finding in the Review
 * body with no thread (its `threadId` starts with `body:`).
 */
export const FindingWork = Schema.Struct({
	threadId: Schema.String,
	path: Schema.String,
	line: Schema.Number,
	body: Schema.String,
	replies: Schema.Array(Schema.Struct({ author: Schema.String, body: Schema.String })),
});
export type FindingWork = typeof FindingWork.Type;

/** The descriptor of a Sandbox environment, as `EnvironmentDescriptor` of the Sandbox module gives it. */
export const EnvironmentDescriptorSchema = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("config"), name: Schema.String }),
	Schema.Struct({
		kind: Schema.Literal("repo"),
		name: Schema.String,
		setup: Schema.optional(Schema.String),
		network: Schema.String,
		secrets: Schema.Array(Schema.String),
	}),
]);

/** The Sandbox environment that a round chose, as `EnvironmentChoice` of the Sandbox module gives it. */
export const EnvironmentChoiceSchema = Schema.Struct({ descriptor: EnvironmentDescriptorSchema, size: Schema.optional(Schema.String) });

/** Why a Steward session ends before its time. */
export const StewardStop = Schema.Literals(["command", "label", "closed"]);
export type StewardStop = typeof StewardStop.Type;

export const EndReason = Schema.Literals(["command", "label", "closed", "idle"]);
export type EndReason = typeof EndReason.Type;

/** A Forge event or a Command for the Steward session of a pull request. */
export const StewardEventSchema = Schema.Union([
	Schema.Struct({ type: Schema.Literal("check-failed"), name: Schema.String }),
	Schema.Struct({ type: Schema.Literal("push") }),
	Schema.Struct({ type: Schema.Literal("look"), classifiers: Schema.optional(Schema.Array(ClassifierWork)) }),
	/**
	 * `@open-ship <instruction>`, or a person's reply in a review thread that a bot in `steward.bots` started
	 * (`inBotThread`): the Steward never replies in a bot's thread, so the reply comes as an instruction.
	 */
	Schema.Struct({ type: Schema.Literal("instruction"), text: Schema.String, author: Schema.String, inBotThread: Schema.optional(Schema.Boolean) }),
	Schema.Struct({ type: Schema.Literal("review-comment"), ...ReviewCommentFields }),
	Schema.Struct({ type: Schema.Literal("stop"), reason: StewardStop }),
]);
export type StewardEvent = typeof StewardEventSchema.Type;

/** What a Steward session works on between its steps. */
export const StewardWork = Schema.Struct({
	/** The number of the next round. */
	round: Schema.Int,
	/**
	 * `<head sha>:<check name>` of each failure a round worked on, so a round does not repeat; `<head sha>:<check name>@<job>`
	 * when the round ran the job again. Also the merges, Findings and Classifier answers that a round worked on.
	 */
	attempted: Schema.Array(Schema.String),
	/** Instructions that the next round follows. */
	instructions: Schema.Array(Schema.Struct({ text: Schema.String, author: Schema.String })),
	/** The head commit and the failures of the round that runs. */
	head: Schema.NullOr(Head),
	failures: Schema.Array(Failure),
	/** The session ends at this time on the Instance clock unless an event comes first. */
	idleUntil: Schema.Number,
	/** The session said once that it waits. */
	announced: Schema.Boolean,
	end: Schema.NullOr(Schema.Struct({ reason: EndReason, detail: Schema.NullOr(Schema.String) })),
	/** The merge conflict that the round that runs resolves. */
	conflict: Schema.NullOr(Conflict),
	/** Ask the Forge again at this time whether the pull request conflicts; it did not know yet. */
	recheckAt: Schema.NullOr(Schema.Number),
	mergeChecks: Schema.Int,
	/** People's review comments that the next round answers. */
	reviewComments: Schema.Array(ReviewCommentWork),
	/** The Important Findings that the round that runs fixes. */
	findings: Schema.Array(FindingWork),
	/** The custom Classifiers that hold the Approvals Check, for the next round. */
	classifiers: Schema.Array(ClassifierWork),
	/** The base branch commit that the `update` step merges into a head branch that is behind it (`update_branch: behind`). */
	update: Schema.NullOr(Conflict),
	/** A monthly Spend limit or an HTTP 402 stopped the last round or the start of it, and the session said so. A round that runs clears it. */
	paused: Schema.Boolean,
	/** How many times the session said that it paused, so each pause comment has its own marker. */
	pauses: Schema.Int,
	/**
	 * The Sandbox environment that `look` chose for the round that runs, from the Repo config on the base branch. The
	 * round creates its Sandbox with it, and opens the Sandbox with it again after a restart, so a change on the base
	 * branch reaches only the next round.
	 */
	environment: Schema.NullOr(EnvironmentChoiceSchema),
});
export type StewardWork = typeof StewardWork.Type;

/** The work of a session that starts. */
export const INITIAL_WORK: StewardWork = {
	round: 1,
	attempted: [],
	instructions: [],
	head: null,
	failures: [],
	idleUntil: 0,
	announced: false,
	end: null,
	conflict: null,
	recheckAt: null,
	mergeChecks: 0,
	reviewComments: [],
	findings: [],
	classifiers: [],
	update: null,
	paused: false,
	pauses: 0,
	environment: null,
};

/**
 * The state of a session as the dashboard and the rules see it. `Looking`: the start or the `look` step runs.
 * `InRound`: a round runs. `Updating`: the base branch merge runs. `Watching`: the session waits for an event.
 * `Paused`: it waits, and a monthly Spend limit or an HTTP 402 stopped its last round. `Ending`: the end step runs.
 */
export const SessionStatus = Schema.Literals(["None", "Looking", "InRound", "Updating", "Watching", "Paused", "Ending", "Ended"]);
export type SessionStatus = typeof SessionStatus.Type;

/** The step that follows a step. `wait`: the session waits for an event. */
export const StepNext = Schema.Literals(["look", "fix", "update", "wait", "end"]);
export type StepNext = typeof StepNext.Type;

/** How a session ended. `stopped`: a Spend limit or a refused payment ended it. */
export const SessionOutcome = Schema.Literals(["done", "failed", "stopped"]);
export type SessionOutcome = typeof SessionOutcome.Type;

/** What a step gave: the next step and the work, or the end of the session. */
export type StepOutcome = { readonly next: StepNext; readonly work: StewardWork } | { readonly end: SessionOutcome };

/** The step that runs in a status: `start` is the first `look` of a session. */
export function phaseOf(status: SessionStatus, step: number): "start" | "look" | "fix" | "update" | "end" | undefined {
	if (status === "Looking") return step === 0 ? "start" : "look";
	if (status === "InRound") return "fix";
	if (status === "Updating") return "update";
	if (status === "Ending") return "end";
	return undefined;
}

function classifierKey(work: ClassifierWork): string {
	return `classifier:${work.headSha}:${work.name}`;
}

/**
 * The work of a session that wakes with `events`: a stop sets why the session ends; instructions, review comments and
 * Classifier answers go to the work of the next round.
 */
export function wakeWork(work: StewardWork, events: readonly StewardEvent[]): StewardWork {
	const instructions = [...work.instructions];
	const reviewComments = [...work.reviewComments];
	const classifiers = [...work.classifiers];
	for (const event of events) {
		if (event.type === "look") {
			for (const c of event.classifiers ?? []) if (!classifiers.some((k) => classifierKey(k) === classifierKey(c))) classifiers.push(c);
		}
		if (event.type === "stop") return { ...work, end: { reason: event.reason, detail: null } };
		if (event.type === "instruction") instructions.push({ text: event.text, author: event.author });
		if (event.type === "review-comment") {
			const { type: _, ...comment } = event;
			reviewComments.push(comment);
		}
	}
	return { ...work, instructions, reviewComments, classifiers };
}

/**
 * The status of a session after a step that does not end it. A stop that came while the step ran ends the session
 * before any other step. A session that waits takes the events that came while the step ran, and looks at once.
 */
export function statusAfter(next: StepNext, work: StewardWork, inbox: readonly StewardEvent[], stopped: boolean): SessionStatus {
	if (next === "end" || stopped) return "Ending";
	if (next === "wait") return inbox.length > 0 ? "Looking" : work.paused ? "Paused" : "Watching";
	return next === "look" ? "Looking" : next === "fix" ? "InRound" : "Updating";
}

/** The inbox after a step: a session that waits or ends takes every event; a step that follows at once takes none. */
export function inboxAfter(next: StepNext, inbox: readonly StewardEvent[], stopped: boolean): readonly StewardEvent[] {
	return next === "wait" || next === "end" || stopped ? [] : inbox;
}

/** The work of a session that its idle deadline ends. */
export function idleWork(work: StewardWork): StewardWork {
	return { ...work, end: { reason: "idle", detail: null } };
}

/** The work of a session that looks again because the Forge did not know whether the pull request conflicts. */
export function recheckWork(work: StewardWork): StewardWork {
	return { ...work, recheckAt: null };
}

/** The inbox with `events` added at its end. */
export function queued(inbox: readonly StewardEvent[], events: readonly StewardEvent[]): StewardEvent[] {
	return [...inbox, ...events];
}

/**
 * The work of a session after a step that does not end it. A stop that came while the step ran sets why the session
 * ends. A session that waits takes the events that came while the step ran.
 */
export function stepWork(next: StepNext, work: StewardWork, inbox: readonly StewardEvent[]): StewardWork {
	if (next === "end") return work;
	for (const event of inbox) if (event.type === "stop") return { ...work, end: { reason: event.reason, detail: null } };
	if (next === "wait" && inbox.length > 0) return wakeWork(work, inbox);
	return work;
}

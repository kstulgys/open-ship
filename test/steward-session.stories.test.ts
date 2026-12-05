// Stories of the StewardSession aggregate: the states that the Steward sagas move a session through. The StewardWork
// policy starts a saga for each step that the state names (look, round, update, end), and each saga ends with
// `RecordStewardStep`. These stories hold the session to one step at a time: an event that comes while a step runs
// waits for the step to end, a paused session looks before it starts a round, and a stop or the idle deadline ends it.
import { Story } from "@alchemy.run/domain/Story";
import * as Domain from "@alchemy.run/domain";
import * as Effect from "effect/Effect";
import { describe, it } from "vitest";
import { SELF_HOSTED } from "../src/program/instance-id.ts";
import {
	EndIdleStewardSession,
	NoStewardSession,
	RecheckStewardMergeable,
	StartStewardSession,
	StewardEventQueued,
	StewardPushStartStopped,
	StewardPushStartUsed,
	StewardSession,
	StewardSessionActive,
	StewardSessionEnded,
	StewardSessionStarted,
	StewardSessionWoke,
	StewardStepRecorded,
	receiveEvent,
	recordStep,
	stewardSessionId,
} from "../src/program/steward-session.ts";
import { INITIAL_WORK, type SessionOutcome, type SessionStatus, type StewardEvent, type StewardWork } from "../src/steward/session-state.ts";

class StewardSessions extends Domain.Model("StewardSessions", { aggregates: [StewardSession] }) {}

const story = Story.make(StewardSessions, {});
const run = (...steps: Parameters<typeof story>) => Effect.runPromise(story(...steps) as Effect.Effect<void, unknown>);

const ID = stewardSessionId(SELF_HOSTED, "acme/app", 7);
const session = StewardSession.ref(ID);
const BASE = "acme/app#7/steward";
const INPUT = { owner: "acme", repo: "app", number: 7, baseRef: "main" };
const PAID = { type: "instance" } as const;
const IDLE_UNTIL = 50_000;
/** The work of a step that waits for the next event until `IDLE_UNTIL`. */
const WAIT: StewardWork = { ...INITIAL_WORK, idleUntil: IDLE_UNTIL };

const start = (onPush = false, at = 1_000) => new StartStewardSession({ session: ID, base: BASE, input: INPUT, paidBy: PAID, onPush, at });
const started = (pushStart: "started" | null = null) => new StewardSessionStarted({ number: 1, run: BASE, input: INPUT, paidBy: PAID, at: 1_000, pushStart });
const recorded = (step: number, status: SessionStatus, work: StewardWork, inbox: readonly StewardEvent[] = []) =>
	new StewardStepRecorded({ run: BASE, step, status, work, idleUntil: work.idleUntil, recheckAt: work.recheckAt, inbox });
const woke = (step: number, status: SessionStatus, work: StewardWork, stopped = false) => new StewardSessionWoke({ run: BASE, step, status, work, stopped });
const ended = (step: number, outcome: SessionOutcome, at: number) => new StewardSessionEnded({ run: BASE, step, outcome, at });
const ending = (work: StewardWork, reason: "command" | "label" | "closed" | "idle"): StewardWork => ({ ...work, end: { reason, detail: null } });

describe("A Steward session", () => {
	it("starts with a look, and a second start while it runs is refused", () =>
		run(
			Story.when(start()),
			Story.then(session, started()),
			Story.state(session, { session: 1, status: "Looking", step: 0 }),
			Story.when(start()),
			Story.rejected(new StewardSessionActive()),
		));

	it("keeps an event that comes while a round runs, and looks at once when the round ends", () =>
		run(
			Story.given(session, started(), recorded(1, "InRound", INITIAL_WORK)),
			Story.when(receiveEvent(ID, { type: "check-failed", name: "test" })),
			Story.then(session, new StewardEventQueued({ run: BASE, inbox: [{ type: "check-failed", name: "test" }], stopped: false })),
			Story.state(session, { status: "InRound", step: 1 }),
			Story.when(recordStep(ID, 1, 1, { next: "wait", work: WAIT }, 3_000)),
			Story.then(session, recorded(2, "Looking", WAIT)),
			Story.state(session, { status: "Looking", step: 2, inbox: [] }),
		));

	it("changes nothing for the report of a step that does not run", () =>
		run(
			Story.given(session, started()),
			Story.when(recordStep(ID, 1, 4, { next: "fix", work: INITIAL_WORK }, 2_000)),
			Story.then(session),
			Story.when(recordStep(ID, 2, 0, { next: "fix", work: INITIAL_WORK }, 2_000)),
			Story.then(session),
			Story.state(session, { status: "Looking", step: 0 }),
		));

	it("waits when paused, and looks before any round when an event comes", () =>
		run(
			Story.given(session, started()),
			Story.when(recordStep(ID, 1, 0, { next: "wait", work: { ...WAIT, paused: true } }, 2_000)),
			Story.then(session, recorded(1, "Paused", { ...WAIT, paused: true })),
			Story.when(receiveEvent(ID, { type: "push" })),
			Story.then(session, woke(2, "Looking", { ...WAIT, paused: true })),
		));

	it("looks again when the Forge did not yet know whether the pull request conflicts", () =>
		run(
			Story.given(session, started(), recorded(1, "Watching", { ...WAIT, recheckAt: 5_000 })),
			Story.when(new RecheckStewardMergeable({ session: ID, number: 1, step: 1 })),
			Story.then(session, woke(2, "Looking", WAIT)),
			Story.state(session, { status: "Looking", recheckAt: null }),
		));

	it("ends at its idle deadline, and not before it", () =>
		run(
			Story.given(session, started(), recorded(1, "Watching", WAIT)),
			Story.when(new EndIdleStewardSession({ session: ID, number: 1, at: IDLE_UNTIL - 1 })),
			Story.then(session),
			Story.when(new EndIdleStewardSession({ session: ID, number: 1, at: IDLE_UNTIL })),
			Story.then(session, woke(2, "Ending", ending(WAIT, "idle"))),
			Story.when(recordStep(ID, 1, 2, { end: "done" }, IDLE_UNTIL + 1)),
			Story.then(session, ended(3, "done", IDLE_UNTIL + 1)),
			Story.state(session, { status: "Ended", outcome: "done", endedAt: IDLE_UNTIL + 1 }),
		));

	it("ends after a person stops it, and a push does not start a session again", () =>
		run(
			Story.given(session, started("started"), recorded(1, "Watching", WAIT)),
			Story.when(receiveEvent(ID, { type: "stop", reason: "command" })),
			Story.then(session, new StewardPushStartStopped(), woke(2, "Ending", ending(WAIT, "command"), true)),
			Story.when(recordStep(ID, 1, 2, { end: "stopped" }, 3_000)),
			Story.then(session, ended(3, "stopped", 3_000)),
			Story.when(start(true)),
			Story.rejected(new StewardPushStartUsed()),
			Story.when(start(false, 4_000)),
			Story.then(session, new StewardSessionStarted({ number: 2, run: `${BASE}/2`, input: INPUT, paidBy: PAID, at: 4_000, pushStart: "stopped" })),
		));

	it("ends a round that a stop cut, before it takes another step", () =>
		run(
			Story.given(session, started(), recorded(1, "InRound", INITIAL_WORK)),
			Story.when(receiveEvent(ID, { type: "stop", reason: "label" })),
			Story.then(session, new StewardPushStartStopped(), new StewardEventQueued({ run: BASE, inbox: [{ type: "stop", reason: "label" }], stopped: true })),
			Story.when(recordStep(ID, 1, 1, { next: "fix", work: INITIAL_WORK }, 3_000)),
			Story.then(session, recorded(2, "Ending", ending(INITIAL_WORK, "label"))),
		));

	it("takes no event when no session runs", () => run(Story.when(receiveEvent(ID, { type: "push" })), Story.rejected(new NoStewardSession())));
});

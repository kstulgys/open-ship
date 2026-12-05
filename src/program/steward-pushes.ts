// The Steward push rules as a Domain aggregate (ADR 0003). The Instance asks this aggregate before each Steward push,
// and pushes only what it records. A push goes only to the head branch of the pull request, never with force, and
// never with a tag. A push goes only while a round runs, and only on top of the head commit that the round works on.
// The rules are invariants and transitions, so the Domain prover checks that no command can record a push that breaks
// them, whatever a model asks for.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";
import { type InstanceId, objectKey } from "./instance-id.ts";

/** The id of the Steward pushes of a pull request: `<Instance id>/<owner>/<repo>#<number>`. */
export function stewardPushesId(instance: InstanceId, repo: string, number: number): string {
	return objectKey(instance, `${repo}#${number}`);
}

/** One push that the Steward asks for, as the model and the round give it. */
const PushRequest = {
	/** The branch the push goes to. */
	branch: Schema.String,
	/** The head branch of the pull request. */
	headRef: Schema.String,
	force: Schema.Boolean,
	/** The tag the push would create; `null` for none. */
	tag: Schema.NullOr(Schema.String),
	/** The head commit before the push, and the commit that the push puts on the branch. */
	oldSha: Schema.String,
	newSha: Schema.String,
};

const Push = Schema.Struct(PushRequest);

export const StewardPushesState = Schema.Struct({
	/** How many pushes the Steward made on the pull request. */
	count: Schema.Int,
	/** The last push, or `null` before the first one. */
	last: Schema.NullOr(Push),
	/** The head commit that the round that runs works on, or `null` when no round runs. A push moves it to its new commit. */
	round: Schema.NullOr(Schema.String),
});
export type StewardPushesState = typeof StewardPushesState.Type;

export class PushAuthorized extends Domain.Event("PushAuthorized", PushRequest) {}
/** A round of the Steward started on the head commit `head`. */
export class PushRoundOpened extends Domain.Event("PushRoundOpened", { head: Schema.String }) {}
/** The round of the Steward ended. */
export class PushRoundClosed extends Domain.Event("PushRoundClosed", {}) {}

/** The push goes to a branch that is not the head branch of the pull request. */
export class OtherBranch extends Domain.Rejection("OtherBranch") {}
/** The push is a force-push. */
export class ForcePush extends Domain.Rejection("ForcePush") {}
/** The push would create a tag. */
export class TagPush extends Domain.Rejection("TagPush") {}
/** No round runs: the round ended, or none started. */
export class NoRound extends Domain.Rejection("NoRound") {}
/** The push does not go on top of the head commit that the round works on. */
export class NotOnHead extends Domain.Rejection("NotOnHead") {}

/** A round starts on the head commit `head`: its pushes go on top of it. */
export class OpenPushRound extends Domain.Command("OpenPushRound", {
	input: { pullRequest: Schema.String, head: Schema.String },
	events: [PushRoundOpened],
}) {}

/** The round ends: no push goes until the next round starts. */
export class ClosePushRound extends Domain.Command("ClosePushRound", {
	input: { pullRequest: Schema.String },
	events: [PushRoundClosed],
}) {}

/** Allow one Steward push, or refuse it with the rule that it breaks. */
export class AuthorizePush extends Domain.Command("AuthorizePush", {
	input: { pullRequest: Schema.String, ...PushRequest },
	events: [PushAuthorized],
	rejects: [OtherBranch, ForcePush, TagPush, NoRound, NotOnHead],
}) {}

export class StewardPushes extends Domain.Aggregate("StewardPushes", {
	id: Schema.String,
	state: StewardPushesState,
	initial: { count: 0, last: null, round: null },
	commands: [AuthorizePush, OpenPushRound, ClosePushRound],
	keyOf: (command) => command.pullRequest,
	decide: {
		AuthorizePush: (state, { branch, headRef, force, tag, oldSha, newSha }) => {
			if (state.round === null) return new NoRound();
			if (oldSha !== state.round) return new NotOnHead();
			if (branch !== headRef) return new OtherBranch();
			if (force) return new ForcePush();
			if (tag !== null) return new TagPush();
			return [new PushAuthorized({ branch, headRef, force, tag, oldSha, newSha })];
		},
		OpenPushRound: (_state, { head }) => [new PushRoundOpened({ head })],
		ClosePushRound: (state) => (state.round === null ? [] : [new PushRoundClosed({})]),
	},
	evolve: {
		PushAuthorized: (state, { branch, headRef, force, tag, oldSha, newSha }) => ({
			count: state.count + 1,
			last: { branch, headRef, force, tag, oldSha, newSha },
			round: newSha,
		}),
		PushRoundOpened: (state, { head }) => ({ ...state, round: head }),
		PushRoundClosed: (state) => ({ ...state, round: null }),
	},
	invariants: {
		OnlyTheHeadBranch: (state) => state.last === null || state.last.branch === state.last.headRef,
		NoForcePush: (state) => state.last === null || !state.last.force,
		NoTag: (state) => state.last === null || state.last.tag === null,
	},
	transitions: {
		EachPushKeepsTheRules: ({ events }) =>
			events.every((event) => event._tag !== "PushAuthorized" || (event.branch === event.headRef && !event.force && event.tag === null)),
		NoPushAfterEnd: ({ before, events }) => events.every((event) => event._tag !== "PushAuthorized" || before.round !== null),
		PushOnTopOfHead: ({ before, events }) => events.every((event) => event._tag !== "PushAuthorized" || event.oldSha === before.round),
	},
}) {}

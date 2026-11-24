// The Dispatcher turns Forge events and Commands into Runs. In this version every connected Repo gets a Review when a
// pull request opens, and `@open-ship steward` asks for a Steward session. Repo config and the draft rules arrive in
// later tickets.
import { canWrite, type Forge, repoFullName } from "../forge/forge.ts";
import type { ForgeEvent } from "../forge/webhooks.ts";

export type CommentEvent = Extract<ForgeEvent, { kind: "issue_comment.created" }>;

export interface DispatchTargets {
	startReview(event: Extract<ForgeEvent, { kind: "pull_request.opened" }>): Promise<unknown>;
	/** A person with write access asked for a Steward session on a pull request. */
	startSteward(event: CommentEvent): Promise<unknown>;
}

export interface Dispatcher {
	dispatch(event: ForgeEvent): Promise<void>;
}

/** A Command: the first word after the trigger phrase, in lower case, and the rest of the first line. */
export interface Command {
	readonly name: string;
	readonly args: string;
}

/** The Command in the first line of a comment, or `undefined` when the comment does not start with the trigger phrase. */
export function parseCommand(body: string, triggerPhrase: string): Command | undefined {
	const first = (body.trimStart().split(/\r?\n/, 1)[0] ?? "").trim();
	if (!first.toLowerCase().startsWith(triggerPhrase.toLowerCase())) return undefined;
	const rest = first.slice(triggerPhrase.length);
	if (rest !== "" && !/^\s/.test(rest)) return undefined;
	const [name = "", ...args] = rest.trim().split(/\s+/);
	return { name: name.toLowerCase(), args: args.join(" ") };
}

export function createDispatcher(options: {
	readonly repos: readonly string[];
	readonly triggerPhrase: string;
	readonly forge: Forge;
	readonly targets: DispatchTargets;
}): Dispatcher {
	const connected = new Set(options.repos.map((r) => r.toLowerCase()));
	return {
		async dispatch(event) {
			if (event.kind === "unhandled") return;
			if (!connected.has(repoFullName(event.repo).toLowerCase())) return;
			if (event.kind === "pull_request.opened") await options.targets.startReview(event);
			if (event.kind === "issue_comment.created") await dispatchComment(event);
		},
	};

	async function dispatchComment(event: CommentEvent): Promise<void> {
		if (!event.isPullRequest || event.comment.authorIsBot) return;
		const command = parseCommand(event.comment.body, options.triggerPhrase);
		if (command?.name !== "steward") return;
		// Commands from users who cannot push are ignored, so outside text cannot start work that pushes code.
		if (!canWrite(await options.forge.getPermission(event.repo, event.comment.author))) return;
		await options.targets.startSteward(event);
	}
}

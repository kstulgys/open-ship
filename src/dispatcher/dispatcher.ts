// The Dispatcher turns Forge events into Runs. In this first version every connected Repo gets a Review when a pull
// request opens. Repo config, Commands and the draft, fork and bot rules arrive in later tickets.
import { repoFullName } from "../forge/forge.ts";
import type { ForgeEvent } from "../forge/webhooks.ts";

export interface DispatchTargets {
	startReview(event: Extract<ForgeEvent, { kind: "pull_request.opened" }>): Promise<unknown>;
}

export interface Dispatcher {
	dispatch(event: ForgeEvent): Promise<void>;
}

export function createDispatcher(options: { readonly repos: readonly string[]; readonly targets: DispatchTargets }): Dispatcher {
	const connected = new Set(options.repos.map((r) => r.toLowerCase()));
	return {
		async dispatch(event) {
			if (event.kind === "unhandled") return;
			if (!connected.has(repoFullName(event.repo).toLowerCase())) return;
			if (event.kind === "pull_request.opened") await options.targets.startReview(event);
		},
	};
}

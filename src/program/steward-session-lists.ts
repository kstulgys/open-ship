// The list changes of the StewardSession aggregate, as pure functions. The rules of the aggregate do not read these
// lists, so the Domain prover takes each function as it is and does not look inside (`opaque` in the rules test).
import type { AgentStop } from "./agent-stop.ts";

/** The rounds of a session with `key` added once. */
export function withAgent(agents: readonly { readonly key: string; readonly role: string }[], key: string, role: string) {
	return agents.some((a) => a.key === key) ? agents : [...agents, { key, role }];
}

/** The stops without the one of `key`, and with `stop` when one is given. */
export function withStop(stops: readonly { readonly key: string; readonly stop: AgentStop }[], key: string, stop: AgentStop | null) {
	const others = stops.filter((s) => s.key !== key);
	return stop === null ? others : [...others, { key, stop }];
}

/** The rounds whose model call got a 402, with `key` added (`on`) or taken out. */
export function withRefused(refused: readonly string[], key: string, on: boolean): readonly string[] {
	const others = refused.filter((k) => k !== key);
	return on ? [...others, key] : others;
}

/** The setup scripts in round order, with the entry of `entry.round` replaced. */
export function withSetupScript<E extends { readonly round: number }>(entries: readonly E[], entry: E): readonly E[] {
	return [...entries.filter((e) => e.round !== entry.round), entry].sort((a, b) => a.round - b.round);
}

type Rerun = { readonly headSha: string; readonly check: string; readonly jobId: number };

/** Whether a job of `check` ran again on `headSha`. */
export function hasRerun(reruns: readonly Rerun[], headSha: string, check: string): boolean {
	return reruns.some((r) => r.headSha === headSha && r.check === check);
}

/** The reruns with the one of `check` on `headSha` added (`rerun`) or taken out. */
export function withRerun(reruns: readonly Rerun[], headSha: string, check: string, rerun: Rerun | null): readonly Rerun[] {
	const others = reruns.filter((r) => r.headSha !== headSha || r.check !== check);
	return rerun === null ? others : [...others, rerun];
}

// The setup script record of a Steward session: for each round with a setup script, the exit code, the duration and
// the end of the output, with the values of the Sandbox environment hidden. The Steward writes it, and the dashboard
// shows it on the Run page. The model and the pull request comments do not get the output of a script that passes.
import type { Json } from "../durable/durable.ts";

/** The setup script of one round. */
export interface SetupScriptRun {
	readonly round: number;
	readonly exitCode: number;
	readonly durationMs: number;
	/** The last 4,000 characters of the output, with each value of the Sandbox environment shown as `***`. */
	readonly output: string;
}

/** The record key of the setup scripts of a Steward session. Each session has its own Run name. */
export function setupScriptsKey(runName: string): string {
	return `${runName}/setup-scripts`;
}

/** The record with the setup script of `entry.round` added. A round that runs again replaces its entry. */
export function withSetupScriptRun(value: Json, entry: SetupScriptRun): Json {
	const kept = setupScriptRuns(value).filter((e) => e.round !== entry.round);
	return [...kept, entry].sort((a, b) => a.round - b.round) as unknown as Json;
}

/** The setup scripts of a Steward session, in round order. Empty when no round had a setup script. */
export async function readSetupScripts(readRecord: (key: string) => Promise<Json>, runName: string): Promise<SetupScriptRun[]> {
	return setupScriptRuns(await readRecord(setupScriptsKey(runName)));
}

function setupScriptRuns(value: Json): SetupScriptRun[] {
	return Array.isArray(value) ? (value as unknown as SetupScriptRun[]) : [];
}

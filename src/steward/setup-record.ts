// The setup script record of a Steward session: for each round with a setup script, the exit code, the duration and
// the end of the output, with the values of the Sandbox environment hidden. The StewardSession aggregate keeps it, and
// the dashboard shows it on the Run page. The model and the pull request comments do not get the output of a script
// that passes.

/** The setup script of one round. */
export interface SetupScriptRun {
	readonly round: number;
	readonly exitCode: number;
	readonly durationMs: number;
	/** The last 4,000 characters of the output, with each value of the Sandbox environment shown as `***`. */
	readonly output: string;
}

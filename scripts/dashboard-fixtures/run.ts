// Fixture states of the page of one Run (`/run?name=...`). The live view connects to no server here, so it shows
// that it connects again.
import { renderRun } from "../../src/dashboard/pages/run.ts";
import { GITHUB, MINUTE, run } from "./data.ts";
import type { Fixture } from "./fixture.ts";

export const fixtures: readonly Fixture[] = [
	{
		page: "run",
		state: "review",
		html: () =>
			renderRun(GITHUB, {
				run: run({ agent: "review", ago: 12 * MINUTE }),
				findings: [{ id: "f-1a2b3c4d", severity: "important", path: "src/sum.ts", line: 2, body: "The total starts at 1.", inline: true }],
				pushes: [],
				setupScripts: [],
			}),
	},
	{
		page: "run",
		state: "steward running",
		html: () =>
			renderRun(GITHUB, {
				run: run({ agent: "steward", status: "running", ago: 3 * MINUTE, cost: null, paidBy: { type: "personal", login: "kstulgys", provider: "anthropic" } }),
				findings: null,
				pushes: [{ run: "x", sha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", comment: "Open Ship pushed 9f8e7d6 to fix the failing check test." }],
				setupScripts: [{ round: 1, exitCode: 0, durationMs: 41_200, output: "added 812 packages in 39s\n\n142 packages are looking for funding" }],
			}),
	},
];

// Fixture states of the page of one pull request (`/pulls/<owner>/<repo>/<number>`).
import { renderPull } from "../../src/dashboard/pages/pull-request.ts";
import { GITHUB, MINUTE, run, spend } from "./data.ts";
import type { Fixture } from "./fixture.ts";

const REVIEW = run({ agent: "review", ago: 30 * MINUTE });
const STEWARD = run({ agent: "steward", ago: 20 * MINUTE, cost: 0.92 });
const FINDINGS = [
	{ id: "f-1a2b3c4d", severity: "important", path: "src/billing/invoice.ts", line: 42, body: "The total starts at 1, so <b>sum([])</b> is 1 and not 0.", inline: true },
	{ id: "f-5e6f7a8b", severity: "nit", path: "src/billing/a/very/long/path/that/goes/on/and/on/to/test/wrapping/invoice-line-items.ts", line: 7, body: "Name the loop variable value.", inline: false },
];
const PUSH = {
	run: STEWARD.name,
	sha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
	comment: "Open Ship pushed 9f8e7d6 to fix the failing check test.\n\nTo undo it: git revert 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
};

export const fixtures: readonly Fixture[] = [
	{
		page: "pull-request",
		state: "review and steward",
		html: () =>
			renderPull(GITHUB, {
				repo: "pexx-me/pexx-saas",
				pullRequest: 118,
				runs: [STEWARD, REVIEW],
				findings: [{ run: REVIEW.name, findings: FINDINGS }],
				pushes: [PUSH],
				spend: spend(1.3413, 160_000),
			}),
	},
	{
		page: "pull-request",
		state: "no findings",
		html: () =>
			renderPull(GITHUB, { repo: "pexx-me/pexx-saas", pullRequest: 119, runs: [REVIEW], findings: [{ run: REVIEW.name, findings: [] }], pushes: [], spend: spend(null, 90_000) }),
	},
	{
		page: "pull-request",
		state: "empty",
		html: () => renderPull(GITHUB, { repo: "pexx-me/pexx-saas", pullRequest: 120, runs: [], findings: [], pushes: [], spend: spend(0, 0) }),
	},
];

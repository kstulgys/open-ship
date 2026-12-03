// Fixture states of the page of one pull request (`/pulls/<owner>/<repo>/<number>`).
import { renderPull } from "../../src/dashboard/pages/pull-request.ts";
import { DAY, GITHUB, HOUR, MINUTE, PROXY, run, spend } from "./data.ts";
import type { Fixture } from "./fixture.ts";

const REPO = "pexx-me/pexx-saas";
const REVIEW = run({ agent: "review", ago: 30 * MINUTE });
const EARLIER_REVIEW = run({ agent: "review", ago: 2 * HOUR, name: `${REPO}#118/review/1f2e3d4c5b6a79880716253443526170819a0b1c` });
const STEWARD = run({ agent: "steward", ago: 20 * MINUTE, cost: 0.92 });
const WAITING_STEWARD = run({ agent: "steward", ago: 4 * HOUR, status: "waiting", cost: 0, tokens: 0 });
const APPROVALS = run({ agent: "approvals", ago: 3 * MINUTE, status: "running", cost: 0.0042, tokens: 2_100 });
const NEW_REVIEW = run({ agent: "review", ago: 2 * MINUTE, status: "running", name: `${REPO}#118/review/aa11bb22cc33dd44ee55ff6600112233445566778` });
const CHECK = run({ agent: "check", ago: 2 * HOUR + 5 * MINUTE, cost: 0, tokens: 0 });
const FINDINGS = [
	{ id: "f-5e6f7a8b", severity: "nit", path: "src/billing/a/very/long/path/that/goes/on/and/on/to/test/wrapping/invoice-line-items.ts", line: 7, body: "Name the loop variable value.", inline: false },
	{ id: "f-1a2b3c4d", severity: "important", path: "src/billing/invoice.ts", line: 42, body: "The total starts at 1, so <b>sum([])</b> is 1 and not 0.\n\nStart the total at 0.", inline: true },
	{ id: "f-9c8d7e6f", severity: "important", path: "src/billing/tax.ts", line: 118, body: "The tax rate of a refund uses the rate of today, not the rate of the invoice date.", inline: true },
	{ id: "f-0a1b2c3d", severity: "pre_existing", path: "src/billing/currency.ts", line: 3, body: "Rounding to two decimals loses the third decimal of JPY prices.", inline: false },
];
const EARLIER_FINDINGS = [{ id: "f-1a2b3c4d", severity: "important", path: "src/billing/invoice.ts", line: 40, body: "The total starts at 1.", inline: true }];
const PUSH = {
	run: STEWARD.name,
	sha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
	comment: "Open Ship pushed 9f8e7d6 to fix the failing check test.\n\nTo undo it: git revert 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
};
const SECOND_PUSH = {
	run: STEWARD.name,
	sha: "0123456789abcdef0123456789abcdef01234567",
	comment: "Open Ship pushed 0123456 to fix the Finding on src/billing/invoice.ts:42.\n\nTo undo it: git revert 0123456789abcdef0123456789abcdef01234567",
};

export const fixtures: readonly Fixture[] = [
	{
		page: "pull-request",
		state: "review and steward",
		html: () =>
			renderPull(GITHUB, {
				repo: REPO,
				pullRequest: 118,
				runs: [APPROVALS, STEWARD, REVIEW, CHECK, EARLIER_REVIEW],
				findings: [
					{ run: EARLIER_REVIEW.name, findings: EARLIER_FINDINGS },
					{ run: REVIEW.name, findings: FINDINGS },
				],
				pushes: [PUSH, SECOND_PUSH],
				spend: spend(1.3413, 160_000),
			}),
	},
	{
		page: "pull-request",
		state: "steward waiting",
		html: () =>
			renderPull(GITHUB, {
				repo: REPO,
				pullRequest: 118,
				runs: [WAITING_STEWARD, REVIEW],
				findings: [{ run: REVIEW.name, findings: FINDINGS }],
				pushes: [],
				spend: spend(0.4213, 115_541),
			}),
	},
	{
		page: "pull-request",
		state: "new review running",
		html: () =>
			renderPull(GITHUB, {
				repo: REPO,
				pullRequest: 118,
				runs: [NEW_REVIEW, STEWARD, REVIEW],
				findings: [{ run: REVIEW.name, findings: FINDINGS }],
				pushes: [PUSH],
				spend: spend(0.9213, 120_000),
			}),
	},
	{
		page: "pull-request",
		state: "no findings",
		html: () => renderPull(GITHUB, { repo: REPO, pullRequest: 119, runs: [REVIEW], findings: [{ run: REVIEW.name, findings: [] }], pushes: [], spend: spend(0.4213, 115_541) }),
	},
	{
		page: "pull-request",
		state: "paid by subscription",
		html: () =>
			renderPull(PROXY, {
				repo: REPO,
				pullRequest: 121,
				runs: [run({ agent: "review", pullRequest: 121, ago: 3 * DAY, cost: null, tokens: 90_000 })],
				findings: [{ run: run({ agent: "review", pullRequest: 121 }).name, findings: FINDINGS.slice(1, 2) }],
				pushes: [],
				spend: spend(null, 90_000),
			}),
	},
	{
		page: "pull-request",
		state: "review running",
		html: () =>
			renderPull(GITHUB, {
				repo: REPO,
				pullRequest: 122,
				runs: [run({ agent: "review", pullRequest: 122, status: "running", ago: MINUTE, cost: 0.0031, tokens: 1_200 })],
				findings: [],
				pushes: [],
				spend: spend(0.0031, 1_200),
			}),
	},
	{
		page: "pull-request",
		state: "empty",
		html: () => renderPull(GITHUB, { repo: REPO, pullRequest: 120, runs: [], findings: [], pushes: [], spend: spend(0, 0) }),
	},
];

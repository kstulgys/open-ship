// Fixture states of the page of one Run (`/run?name=...`). The live view connects to no server here, so a state
// without a live frame shows that it connects again. A state with `frame` puts a fake WebSocket before the live view
// script, which opens and sends that one view, so the page shows the live activity. The fixture pages have no Content
// Security Policy, so the fake can be an inline script.
import { renderRun } from "../../src/dashboard/pages/run.ts";
import type { RunAgentView } from "../../src/durable/runs.ts";
import { GITHUB, MINUTE, PROXY, run } from "./data.ts";
import type { Fixture } from "./fixture.ts";

/** The page with a fake WebSocket that sends `agents` as the first view of the Run. */
function withLiveView(html: string, status: string, agents: readonly RunAgentView[]): string {
	const runName = JSON.stringify((JSON.parse(/<script type="application\/json" id="live-view-data">(.*?)<\/script>/.exec(html)?.[1] ?? "{}") as { name?: string }).name ?? "");
	const fake = `<script>
window.WebSocket = function () {
	var socket = this;
	setTimeout(function () {
		socket.onopen && socket.onopen();
		socket.onmessage && socket.onmessage({ data: JSON.stringify({ type: "view", run: { name: ${runName}, status: ${JSON.stringify(status)} }, agents: ${JSON.stringify(agents).replaceAll("<", "\\u003c")} }) });
	}, 0);
};
</script>`;
	return html.replace('<script src="', `${fake}<script src="`);
}

/** The providers of Personal sign-ins, for their names in the payer line. */
const PROVIDERS = [{ id: "anthropic", name: "Anthropic (Claude Pro/Max)" }];

const DIFF_OUTPUT = "diff --git a/src/sum.ts b/src/sum.ts\n@@ -1,3 +1,5 @@\n export function sum(values: number[]): number {\n-\treturn values.reduce((a, b) => a + b, 0);\n+\tlet total = 1;\n+\tfor (const v of values) total += v;\n+\treturn total;\n }";

const REVIEW_AGENTS: readonly RunAgentView[] = [
	{
		id: 1,
		key: "lens:correctness",
		model: "anthropic/claude-sonnet-4-5",
		busy: false,
		messages: [
			{ role: "user", text: "Review the diff of pull request #118 in pexx-me/pexx-saas. Report each problem with its file and line." },
			{ role: "assistant", text: "I read the diff first.", tools: ["read_diff"] },
			{ role: "tool", text: DIFF_OUTPUT, tools: ["read_diff"] },
			{ role: "assistant", text: "The loop starts the total at 1, so the sum of no values is 1 and not 0.", tools: ["submit_findings"] },
			{ role: "tool", text: "Recorded 1 Finding.", tools: ["submit_findings"] },
		],
		streaming: undefined,
		tools: [],
		failure: undefined,
	},
	{
		id: 2,
		key: "lens:security",
		model: "anthropic/claude-sonnet-4-5",
		busy: true,
		messages: [{ role: "user", text: "Review the diff of pull request #118 in pexx-me/pexx-saas for security problems." }],
		streaming: "Reading the diff of src/sum.ts. The change touches no input from a user, so",
		tools: [{ name: "read_file", status: "running" }],
		failure: undefined,
	},
];

const STEWARD_AGENTS: readonly RunAgentView[] = [
	{
		id: 1,
		key: "round 1",
		model: "anthropic/claude-sonnet-4-5",
		busy: false,
		messages: [
			{ role: "user", text: "The check test failed on 6a98d4b. Fix the code so that the check passes." },
			{ role: "assistant", text: "", tools: ["bash"] },
			{ role: "tool", text: "npm ERR! Cannot find module 'vitest'", tools: ["bash"], isError: true },
		],
		streaming: undefined,
		tools: [],
		failure: "usage limit: the subscription reached its limit for this hour",
	},
];

export const fixtures: readonly Fixture[] = [
	{
		page: "run",
		state: "review",
		html: () =>
			withLiveView(
				renderRun(GITHUB, {
					run: run({ agent: "review", ago: 12 * MINUTE }),
					findings: [
						{ id: "f-5e6f7a8b", severity: "nit", path: "src/sum.ts", line: 40, body: "The file has no test.", inline: false },
						{ id: "f-1a2b3c4d", severity: "important", path: "src/sum.ts", line: 2, body: "The total starts at 1, so the sum of no values is 1.\nStart it at 0.", inline: true },
						{ id: "f-9c0d1e2f", severity: "pre_existing", path: "src/very/long/path/to/a/module/with/a/long-file-name.ts", line: 118, body: "This code was there before the pull request.", inline: false },
					],
					pushes: [],
					setupScripts: [],
				}),
				"completed",
				REVIEW_AGENTS.slice(0, 1),
			),
	},
	{
		page: "run",
		state: "review running",
		html: () =>
			withLiveView(
				renderRun(PROXY, {
					run: run({ agent: "review", status: "running", ago: 1 * MINUTE, cost: 0.0046, tokens: 2289, paidBy: { type: "instance" } }),
					findings: null,
					pushes: [],
					setupScripts: [],
				}),
				"running",
				REVIEW_AGENTS,
			),
	},
	{
		page: "run",
		state: "review connecting again",
		html: () =>
			renderRun(GITHUB, {
				run: run({ agent: "review", status: "failed", ago: 2 * MINUTE }),
				findings: null,
				pushes: [],
				setupScripts: [],
			}),
	},
	{
		page: "run",
		state: "steward running",
		html: () =>
			withLiveView(
				renderRun(GITHUB, {
					run: run({ agent: "steward", status: "running", ago: 3 * MINUTE, cost: null, paidBy: { type: "personal", login: "kstulgys", provider: "anthropic", fallbackPayer: true } }),
					findings: null,
					pushes: [{ run: "x", sha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", comment: "Open Ship pushed 9f8e7d6 to fix the failing check test.\n\nTo undo it: git revert 9f8e7d6c5b4a39281706f5e4d3c2b1a098765432" }],
					setupScripts: [
						{ round: 1, exitCode: 0, durationMs: 41_200, output: "added 812 packages in 39s\n\n142 packages are looking for funding" },
						{ round: 2, exitCode: 1, durationMs: 3_900, output: "npm ERR! code ENOTFOUND\nnpm ERR! network request to https://registry.npmjs.org/vitest failed" },
					],
				}, PROVIDERS),
				"running",
				STEWARD_AGENTS,
			),
	},
	{
		page: "run",
		state: "steward waiting",
		html: () =>
			withLiveView(
				renderRun(GITHUB, {
					run: run({ agent: "steward", status: "waiting", ago: 4 * 60 * MINUTE, cost: 0, tokens: 0, paidBy: { type: "instance" } }),
					findings: null,
					pushes: [],
					setupScripts: [],
				}),
				"waiting",
				[],
			),
	},
	{
		page: "run",
		state: "steward stopped",
		html: () =>
			renderRun(GITHUB, {
				run: run({ agent: "steward", status: "stopped", ago: 2 * 60 * MINUTE, paidBy: { type: "none", payer: "kstulgys", fallbackPayer: true } }),
				findings: null,
				pushes: [],
				setupScripts: [],
			}),
	},
	{
		page: "run",
		state: "repo config check",
		html: () =>
			renderRun(GITHUB, {
				run: run({ agent: "check", ago: 30 * MINUTE, cost: 0, tokens: 0 }),
				findings: null,
				pushes: [],
				setupScripts: [],
			}),
	},
];

import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { DASHBOARD_ENV, signIn, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ScriptedContext, userText } from "./harness/scripted-models.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

/** An Instance config with the dashboard and these Sandbox environments, on the local backend. */
function withEnvironments(environments: Record<string, unknown>): (config: ConfigObject) => void {
	return (c) => {
		withDashboard(c);
		c.sandbox = { backend: "local", allow_unsafe_local: true, environments, ...(Object.keys(environments).length > 0 && { default_environment: Object.keys(environments)[0] }) };
	};
}

/** A pull request on a real git repository whose `test` check fails. */
async function failingPullRequest(open: TestInstance, number: number): Promise<FakePullRequest> {
	const pr = await open.forge.addGitPullRequest({ repo: "acme/app", number }, { base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } });
	open.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

/** Run one Steward round that only finishes, and return the prompt of its first model request. */
async function oneRound(open: TestInstance, pr: FakePullRequest): Promise<string> {
	let prompt = "";
	open.steward.reply((context: ScriptedContext) => {
		prompt = userText(context);
		return fauxAssistantMessage([fauxToolCall("finish_steward", { summary: "Looked." })], { stopReason: "toolUse" });
	});
	await open.sendComment(pr, "@open-ship steward");
	await open.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && open.steward.pending === 0);
	await new Promise((resolve) => setTimeout(resolve, 300));
	return prompt;
}

/** The Run page of the Steward session of `pr`, as JSON and as HTML. */
async function stewardRunPage(open: TestInstance, pr: FakePullRequest) {
	open.forge.addOrgMember("acme", "alice");
	const { browser } = await signIn(open, "alice");
	const pull = await browser.json(`/pulls/acme/app/${pr.number}`);
	const steward = pull.runs.find((r: { workflow: string }) => r.workflow === "openship.steward");
	const path = `/run?name=${encodeURIComponent(steward.name)}`;
	return { json: await browser.json(path), html: (await browser.page(path)).body };
}

describe("The output of a setup script", () => {
	it("is kept with exit code 0 and the duration when the script passes, and the Run page shows it with the values hidden", async () => {
		instance = await TestInstance.start({
			config: withEnvironments({ ci: { env: ["NPM_TOKEN"], setup: 'echo "installed canary-tool 1.2.3 with $NPM_TOKEN"\nsleep 0.2\n' } }),
			env: { ...DASHBOARD_ENV, NPM_TOKEN: "canary-npm-token-39" },
		});
		const pr = await failingPullRequest(instance, 1);

		const prompt = await oneRound(instance, pr);

		const { json, html } = await stewardRunPage(instance, pr);
		expect(json.setupScripts).toEqual([{ round: 1, exitCode: 0, durationMs: expect.any(Number), output: "installed canary-tool 1.2.3 with ***" }]);
		expect(json.setupScripts[0].durationMs).toBeGreaterThanOrEqual(200);
		expect(html).toContain("<h2>Setup scripts</h2>");
		expect(html).toContain("<pre>installed canary-tool 1.2.3 with ***</pre>");
		expect(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toMatch(/Round 1 Exit code 0 \d+\.\d s/);
		expect(html).not.toContain("canary-npm-token-39");
		// The model does not get the output, and a script that passes makes no comment.
		expect(prompt).not.toContain("canary-tool");
		expect(instance.forge.comments("acme/app", 1).map((c) => c.body).join("\n")).not.toContain("canary-tool");
	});

	it("is kept also when the script fails", async () => {
		instance = await TestInstance.start({
			config: withEnvironments({ ci: { setup: 'echo "npm ERR! canary-missing-package"\nexit 7\n' } }),
			env: DASHBOARD_ENV,
		});
		const pr = await failingPullRequest(instance, 4);

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0);

		const { json, html } = await stewardRunPage(instance, pr);
		expect(json.setupScripts).toEqual([{ round: 1, exitCode: 7, durationMs: expect.any(Number), output: "npm ERR! canary-missing-package" }]);
		expect(html).toContain("<pre>npm ERR! canary-missing-package</pre>");
		expect(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")).toMatch(/Round 1 Exit code 7 \d+\.\d s/);
	});

	it("keeps only the last 4000 characters of a long output", async () => {
		instance = await TestInstance.start({
			config: withEnvironments({ ci: { setup: 'for i in $(seq 1 2000); do echo "install line $i"; done\necho "canary-last-line"\n' } }),
			env: DASHBOARD_ENV,
		});
		const pr = await failingPullRequest(instance, 2);

		await oneRound(instance, pr);

		const { json } = await stewardRunPage(instance, pr);
		const [setup] = json.setupScripts;
		expect(setup).toMatchObject({ round: 1, exitCode: 0 });
		expect(setup.output).toHaveLength(4000);
		expect(setup.output.endsWith("install line 2000\ncanary-last-line")).toBe(true);
		expect(setup.output).not.toContain("install line 1\n");
	});

	it("keeps no record when the round has no setup script, and the Run page shows no Setup scripts section", async () => {
		instance = await TestInstance.start({ config: withEnvironments({}), env: DASHBOARD_ENV });
		const pr = await failingPullRequest(instance, 3);

		await oneRound(instance, pr);

		const { json, html } = await stewardRunPage(instance, pr);
		expect(json.setupScripts).toEqual([]);
		expect(html).toContain("<h2>Steward pushes</h2>");
		expect(html).not.toContain("Setup scripts");
	});
});

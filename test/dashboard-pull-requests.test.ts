// The home page (`/`): the Runs of the current page, grouped by pull request.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { rule } from "./harness/approvals.ts";
import { DASHBOARD_ENV, signIn, withDashboard } from "./harness/dashboard.ts";
import { POLICY_PATH } from "./harness/fake-forge.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

const CONFIG_DIFF = `diff --git a/.open-ship/config.yml b/.open-ship/config.yml
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/.open-ship/config.yml
@@ -0,0 +1,2 @@
+review:
+  trigger: always
`;

/** The text a person reads on a page: the HTML with no tags and no extra spaces. */
function textOf(html: string): string {
	return html
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.replace(/ ([:,.])/g, "$1");
}

function count(text: string, part: string): number {
	return text.split(part).length - 1;
}

describe.each(RUNTIMES)("Pull requests page (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	it("shows the Runs of one pull request as one row, with the status of the newest Run of each Agent", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const first = await open.forge.addGitPullRequest(
			{ repo: "acme/app", number: 1 },
			{ base: { "src/sum.ts": "export const one = 1;\n" }, head: { "src/sum.ts": "export const one = 2;\n" } },
		);
		open.forge.addCheckFailure("acme/app", first.headSha, { name: "test", log: "expected 2 to be 1" });
		await open.sendComment(first, "@open-ship review");
		await open.reviewCompleted(first);
		// The Steward round stays in its model call, so the session runs while the page is read. After a round, the session
		// sleeps until the next event, and the page says "Steward: Waiting".
		const round = open.steward.hang();
		await open.sendComment(first, "@open-ship steward");
		await round.reached;
		// A real commit, as on GitHub: the git repository of the Repo has the new head commit.
		const headSha = await open.forge.commitToBranch(first.repo, first.headRef, { "src/sum.ts": "export const one = 3;\n" }, "Change the sum again");
		const second = open.forge.push(first, { headSha });
		const hold = open.lens.holdStream("Reading the diff.");
		await open.sendComment(second, "@open-ship review");
		await hold.reached;

		const { browser } = await signIn(open, "alice");
		const runs = (await browser.json("/")).runs as { workflow: string }[];
		expect(runs.map((r) => r.workflow)).toEqual(["openship.review", "openship.steward", "openship.review"]);
		const page = await browser.page("/");
		expect(count(page.body, 'href="/pulls/acme/app/1"')).toBe(1);
		const text = textOf(page.body);
		expect(text).toContain("Review: Running");
		expect(text).not.toContain("Review: Done");
		expect(text).toContain("Steward: Running");
		hold.release();
	});

	it("gives the Repo config check no badge of its own, and shows a Run with no pull request as its own row", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.setPolicy("acme/app", { version: 1, mode: "observe", rules: [rule("Code changes", ["**"], "comments", 2)] });
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 2, diff: CONFIG_DIFF });
		open.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "review:\n  trigger: always\n");
		await open.sendPullRequest("opened", pr);
		await open.forge.waitFor((f) => f.comments("acme/app", 2).length > 0);
		await open.sendComment(pr, "@open-ship review");
		await open.reviewCompleted(pr);
		await open.sendFilePush(open.forge.pushFiles("acme/app", "main", { [POLICY_PATH]: stringify({ version: 1, mode: "enforce", rules: [] }) }));
		await open.settle();

		const { browser } = await signIn(open, "alice");
		const runs = (await browser.json("/")).runs as { name: string; workflow: string }[];
		expect(runs.map((r) => r.workflow)).toContain("openship.repo-config-check");
		const policyChange = runs.find((r) => r.workflow === "openship.policy-change")!;
		const page = await browser.page("/");
		const text = textOf(page.body);
		expect(text).toContain("#2 on GitHub (opens in a new tab) Review: Done Approvals: Done");
		expect(text).not.toContain("Repo config check");
		expect(count(page.body, 'href="/pulls/acme/app/2"')).toBe(1);
		expect(page.body).toContain(`href="/run?name=${encodeURIComponent(policyChange.name)}"`);
		expect(text).toContain("acme/app No pull request Policy change: Done");
	});

	it("shows the empty state when the person can read no Run", async () => {
		instance = await startOn({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.setPermission("acme/app", "alice", "none");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 3 });
		await open.sendComment(pr, "@open-ship review");
		await open.reviewCompleted(pr);

		const { browser } = await signIn(open, "alice");
		expect(await browser.json("/")).toEqual({ user: "alice", runs: [], next: null });
		const text = textOf((await browser.page("/")).body);
		expect(text).toContain("No pull requests yet");
		expect(text).toContain("Open a pull request in a connected Repo.");
		expect(text).not.toContain("Older");
	});
});

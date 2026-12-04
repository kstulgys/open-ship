import { afterEach, describe, expect, it } from "vitest";
import { DASHBOARD_ENV, signIn, withDashboard } from "./harness/dashboard.ts";
import { TestInstance } from "./harness/test-instance.ts";


// The Run page as a person reads it: the summary sentence first, the Run name as secondary text, the Findings, and
// the live activity. The JSON answer and the live view protocol have their own tests in dashboard.test.ts.

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

const PRICES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/** The text of a page as a person reads it: no script, no tags, one space between words. */
function pageText(html: string): string {
	return html
		.replace(/<script[\s\S]*?<\/script>/g, " ")
		.replace(/<[^>]+>/g, " ")
		.replaceAll("&amp;", "&")
		.replace(/\s+/g, " ");
}

/** The h1 of a page, with its tags. */
function heading(html: string): string {
	return /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1] ?? "";
}

describe("Run page", () => {
	it("shows a Run with no agent, such as a Merge queue stamp, with its status", async () => {
		instance = await TestInstance.start({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.forge.setPolicy("acme/app", { version: 1, mode: "observe", rules: [] });
		const group = open.forge.addMergeGroup([open.forge.addPullRequest({ repo: "acme/app", number: 10 })]);
		await open.sendMergeGroup(group, { deliveryId: "queue-delivery" });
		await open.mergeQueueStamp(group);

		const { browser } = await signIn(open, "alice");
		const name = `acme/app/merge-queue/${group.headSha}/queue-delivery`;
		const page = await browser.page(`/run?name=${encodeURIComponent(name)}`);
		expect(page.status).toBe(200);
		const text = pageText(page.body);
		expect(text).toContain(name);
		expect(text).toContain("Merge queue stamp");
		expect(text).toContain("Done");
		// The live view follows the Run from the Run list: it has no agent.
		const live = await browser.live(name);
		const frame = await live.waitFor((f) => f.run?.status === "completed");
		expect(frame.agents).toEqual([]);
		live.close();
	});

	it("opens with one sentence: the Agent, the pull request, the status word and the AI spend; the Run name is secondary", async () => {
		instance = await TestInstance.start({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		open.lens.prices = PRICES;
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 7 });
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await open.sendComment(pr, "@open-ship review");
		await open.reviewCompleted(pr);

		const { browser } = await signIn(open, "alice");
		const name = open.reviewRunName(pr);
		const json = await browser.json(`/run?name=${encodeURIComponent(name)}`);
		const page = await browser.page(`/run?name=${encodeURIComponent(name)}`);
		expect(page.status).toBe(200);
		const text = pageText(page.body);
		expect(text).toMatch(/The Review of acme\/app#7 is Done and its AI spend is \$\d+\.\d{2,4}\./);
		expect(json.run.spend.cost).toBeGreaterThan(0);
		expect(heading(page.body)).toContain('href="/pulls/acme/app/7"');
		expect(heading(page.body)).not.toContain(name);
		expect(text).toContain(name);
		expect(text).toContain("Problems found");
		expect(text).toContain("src/sum.ts:2");
		expect(text).toContain("Live activity");
		expect(text).not.toContain("completed");
	});

	it("says Running while the Agent still works", async () => {
		instance = await TestInstance.start({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 8 });
		const hold = open.lens.holdStream("Reading the diff.");
		await open.sendComment(pr, "@open-ship review");
		await hold.reached;

		const { browser } = await signIn(open, "alice");
		const page = await browser.page(`/run?name=${encodeURIComponent(open.reviewRunName(pr))}`);
		expect(pageText(page.body)).toContain("The Review of acme/app#8 is Running");
		hold.release();
		await open.reviewCompleted(pr);
	});

	it("lists the problems by Severity, as the pull request page does: the most severe first, each with its file and line", async () => {
		instance = await TestInstance.start({ config: withDashboard, env: DASHBOARD_ENV });
		const open = instance;
		open.forge.addOrgMember("acme", "alice");
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 9 });
		open.lens.replyWithFindings([
			{ path: "src/sum.ts", line: 40, body: "The file has no test.", severity: "nit" },
			{ path: "src/sum.ts", line: 2, body: "The total starts at 1.", severity: "important" },
		]);
		await open.sendComment(pr, "@open-ship review");
		await open.reviewCompleted(pr);

		const { browser } = await signIn(open, "alice");
		const page = await browser.page(`/run?name=${encodeURIComponent(open.reviewRunName(pr))}`);
		const text = pageText(page.body);
		expect(text).toContain("Important 1 problem src/sum.ts:2 The total starts at 1.");
		expect(text).toContain("Nit 1 problem src/sum.ts:40 The file has no test.");
		expect(text.indexOf("Important 1 problem")).toBeLessThan(text.indexOf("Nit 1 problem"));
	});
});

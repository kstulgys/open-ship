import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

function reviewChecks(t: TestInstance, pr: FakePullRequest) {
	return t.forge.checks(pr.repo).filter((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha);
}

describe.each(RUNTIMES)("Draft and fork pull requests (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("skips an automatic Review of a draft and posts one tip comment that says why", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 1, draft: true });

		await instance.sendPullRequest("opened", pr);
		await instance.sendPullRequest("synchronize", instance.forge.push(pr, { headSha: "push1".padEnd(40, "0") }));
		await instance.settle();

		expect(instance.forge.checks("acme/app").filter((c) => /^(head1|push1)/.test(c.headSha))).toEqual([]);
		const comments = instance.forge.comments("acme/app", 1);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toMatch(/draft/i);
		expect(comments[0]!.body).toContain("@open-ship review");
	});

	it("reviews a draft once it is marked ready for review", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const draft = instance.forge.addPullRequest({ repo: "acme/app", number: 2, draft: true });
		await instance.sendPullRequest("opened", draft);

		const ready = instance.forge.addPullRequest({ ...draft, draft: false });
		instance.lens.replyWithFindings([]);
		await instance.sendPullRequest("ready_for_review", ready);
		await instance.reviewCompleted(ready);

		expect(reviewChecks(instance, ready)).toHaveLength(1);
	});

	it("skips an automatic Review of a fork pull request and posts a tip comment", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 3, fork: true, author: "contributor" });

		await instance.sendPullRequest("opened", pr);
		await instance.settle();

		expect(reviewChecks(instance, pr)).toEqual([]);
		const comments = instance.forge.comments("acme/app", 3);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toMatch(/fork/i);
	});

	it("posts no tip in a Repo set to manual, where no automatic Review was expected", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 4, draft: true });

		await instance.sendPullRequest("opened", pr);
		await instance.settle();

		expect(instance.forge.comments("acme/app", 4)).toEqual([]);
	});

	it.each([
		["draft", { draft: true }],
		["fork", { fork: true, author: "contributor" }],
	])("reviews a %s pull request on a Command", async (_kind, fields) => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		instance.forge.setPermission("acme/app", "maintainer", "write");
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 5, ...fields });
		instance.lens.replyWithFindings([]);

		await instance.sendComment(pr, "@open-ship review", { author: "maintainer" });
		await instance.reviewCompleted(pr);

		expect(reviewChecks(instance, pr)).toHaveLength(1);
	});
});


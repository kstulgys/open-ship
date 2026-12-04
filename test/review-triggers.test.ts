import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

/** Review checks on one head commit. */
function reviewChecks(t: TestInstance, pr: FakePullRequest) {
	return t.forge.checks(pr.repo).filter((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha);
}

describe.each(RUNTIMES)("Review triggers from the Repo config (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("starts no Review on a Repo with no Repo config", async () => {
		instance = await startOn();
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 1 });

		await instance.sendPullRequest("opened", pr);
		await instance.settle();

		expect(reviewChecks(instance, pr)).toEqual([]);
		expect(instance.forge.reviews("acme/app", 1)).toEqual([]);
	});

	it("with trigger once, reviews on opened, reopened and ready for review, and not on a push", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const opened = instance.forge.addPullRequest({ repo: "acme/app", number: 2 });
		const reopened = instance.forge.addPullRequest({ repo: "acme/app", number: 3 });
		const ready = instance.forge.addPullRequest({ repo: "acme/app", number: 4 });
		instance.lens.replyWithFindings([]);
		instance.lens.replyWithFindings([]);
		instance.lens.replyWithFindings([]);

		await instance.sendPullRequest("opened", opened);
		await instance.sendPullRequest("reopened", reopened);
		await instance.sendPullRequest("ready_for_review", ready);
		await Promise.all([opened, reopened, ready].map((pr) => instance!.reviewCompleted(pr)));

		const pushed = instance.forge.push(opened, { headSha: "pushed2".padEnd(40, "0"), diff: "diff --git a/x b/x\n" });
		await instance.sendPullRequest("synchronize", pushed);
		await instance.settle();

		expect(reviewChecks(instance, pushed)).toEqual([]);
		for (const pr of [opened, reopened, ready]) expect(reviewChecks(instance, pr)).toHaveLength(1);
	});

	it("with trigger every-push, also reviews each push", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 5 });
		instance.lens.replyWithFindings([]);
		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		const pushed = instance.forge.push(pr, { headSha: "pushed5".padEnd(40, "0"), diff: "diff --git a/y b/y\n" });
		instance.lens.replyWithFindings([{ path: "y", line: 1, body: "A new problem." }]);
		await instance.sendPullRequest("synchronize", pushed);
		await instance.reviewCompleted(pushed);

		expect(reviewChecks(instance, pushed)).toMatchObject([{ status: "completed", conclusion: "neutral" }]);
		expect(instance.forge.reviews("acme/app", 5).map((r) => r.commitId)).toEqual([pr.headSha, pushed.headSha]);
	});

	it("with trigger manual, starts no Review on opened or on a push", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 6 });

		await instance.sendPullRequest("opened", pr);
		await instance.sendPullRequest("synchronize", instance.forge.push(pr, { headSha: "pushed6".padEnd(40, "0") }));
		await instance.settle();

		expect(instance.forge.checks("acme/app").filter((c) => c.headSha.startsWith("head6") || c.headSha.startsWith("pushed6"))).toEqual([]);
	});

	it("reads the trigger from the base branch, so a pull request cannot change it for itself", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } }, "main");
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 7 });
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } }, pr.headSha);
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "every-push" } }, pr.headRef);

		await instance.sendPullRequest("opened", pr);
		await instance.settle();

		expect(reviewChecks(instance, pr)).toEqual([]);
	});

	it("reads the base branch of the pull request, not the default branch", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } }, "release");
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 8, baseRef: "release" });
		instance.lens.replyWithFindings([]);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(reviewChecks(instance, pr)).toHaveLength(1);
	});
});


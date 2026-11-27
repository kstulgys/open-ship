import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { DASHBOARD_ENV, signIn, withDashboard } from "./harness/dashboard.ts";
import { TestInstance } from "./harness/test-instance.ts";

describe("Organization Repos", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("connects every Repo of an organization named as <org>/*, and no Repo of another organization", async () => {
		instance = await TestInstance.start({ config: (c) => (c.repos = ["acme/*"]) });
		instance.forge.setRepoConfig("acme/new-repo", { review: { trigger: "once" } });
		instance.forge.setRepoConfig("other/repo", { review: { trigger: "once" } });
		const inOrg = instance.forge.addPullRequest({ repo: "acme/new-repo", number: 1 });
		const outside = instance.forge.addPullRequest({ repo: "other/repo", number: 2 });
		instance.lens.replyWithFindings([]);

		await instance.sendPullRequest("opened", outside);
		await instance.sendPullRequest("opened", inOrg);
		await instance.reviewCompleted(inOrg);
		await instance.settle("acme/new-repo");

		expect(instance.forge.checks("acme/new-repo").filter((c) => c.headSha === inOrg.headSha)).toHaveLength(1);
		expect(instance.forge.checks("other/repo")).toEqual([]);
	});

	it("shows the Runs and Spend of each Repo of the organization that a user can read on the dashboard", async () => {
		instance = await TestInstance.start({
			config: (c) => {
				withDashboard(c);
				c.repos = ["acme/*"];
			},
			env: DASHBOARD_ENV,
		});
		const t = instance;
		t.forge.addOrgMember("acme", "alice");
		t.forge.setPermission("acme/secret", "alice", "none");
		const visible = t.forge.addPullRequest({ repo: "acme/app", number: 1 });
		const hidden = t.forge.addPullRequest({ repo: "acme/secret", number: 2 });
		for (const pr of [visible, hidden]) {
			await t.sendComment(pr, "@open-ship review");
			await t.reviewCompleted(pr);
		}

		const { browser: alice } = await signIn(t, "alice");
		const runs = (await alice.json("/")).runs as { repo: string }[];
		expect(runs.map((r) => r.repo)).toEqual(["acme/app"]);
		expect((await alice.page("/pulls/acme/secret/2")).status).toBe(404);
		expect((await alice.json("/spend")).repos.map((r: { repo: string }) => r.repo)).toEqual(["acme/app"]);
	});

	it("refuses a Repo entry with a wildcard anywhere other than the whole name", async () => {
		await expect(TestInstance.start({ config: (c) => (c.repos = ["acme/app-*"]) })).rejects.toThrow(
			"repos[0]: must look like owner/name or owner/*",
		);
	});
});

/** Review Checks on the head commit of `pr`. */
function reviewChecks(t: TestInstance, pr: FakePullRequest) {
	return t.forge.checks(pr.repo).filter((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha);
}

describe("Default Repo config", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("gives a Repo with no Repo config file the Default Repo config", async () => {
		instance = await TestInstance.start({
			config: (c) => {
				c.repos = ["acme/*"];
				c.repo_defaults = { review: { trigger: "once" } };
			},
		});
		const pr = instance.forge.addPullRequest({ repo: "acme/new-repo", number: 1 });
		instance.lens.replyWithFindings([]);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(reviewChecks(instance, pr)).toHaveLength(1);
	});

	it("follows only the Repo config file where one exists", async () => {
		instance = await TestInstance.start({ config: (c) => (c.repo_defaults = { review: { trigger: "every-push" } }) });
		const t = instance;
		t.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
		const manual = t.forge.addPullRequest({ repo: "acme/app", number: 2 });
		const opened = t.forge.addPullRequest({ repo: "acme/app", number: 3 });
		t.lens.replyWithFindings([]);

		await t.sendPullRequest("opened", manual);
		await t.settle();
		expect(reviewChecks(t, manual)).toEqual([]);

		// A file that sets no review trigger gets the default of a file (once), not every-push from the Default Repo
		// config.
		t.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		await t.sendPullRequest("opened", opened);
		await t.reviewCompleted(opened);
		const pushed = t.forge.push(opened, { headSha: "push1".padEnd(40, "0") });
		await t.sendPullRequest("synchronize", pushed);
		await t.settle();
		expect(reviewChecks(t, pushed)).toEqual([]);
	});

	it("names the Default Repo config when its Steward mode is off and a person asks for a session", async () => {
		instance = await TestInstance.start({ config: (c) => (c.repo_defaults = { steward: { mode: "off" } }) });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 5 });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor((f) => f.comments("acme/app", 5).length > 0);

		const comments = instance.forge.comments("acme/app", 5);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toContain("Default Repo config");
	});

	it("without a Default Repo config, starts no automatic Run in a Repo with no Repo config file", async () => {
		instance = await TestInstance.start();
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 4 });

		await instance.sendPullRequest("opened", pr);
		await instance.settle();

		expect(reviewChecks(instance, pr)).toEqual([]);
	});

	it("stops boot and check-config on a Default Repo config that breaks the Repo config rules", async () => {
		const broken = (c: Record<string, any>) => (c.repo_defaults = { review: { trigger: "sometimes" }, colour: "blue" });
		const error = await TestInstance.start({ config: broken }).catch((e: unknown) => e as Error);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain('repo_defaults: `review.trigger`: must be one of once, every-push, manual (found "sometimes")');
		expect((error as Error).message).toContain("repo_defaults: `colour`: unknown key");

		instance = await TestInstance.start({ boot: false, config: broken });
		await expect(instance.checkConfig()).rejects.toThrow("repo_defaults: `review.trigger`: must be one of");
		await expect(TestInstance.start({ config: (c) => (c.repo_defaults = ["once"]) })).rejects.toThrow("repo_defaults: must be a mapping");
	});
});

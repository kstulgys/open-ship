import { afterEach, describe, expect, it } from "vitest";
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

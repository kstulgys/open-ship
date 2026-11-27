import { readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { rule } from "./harness/approvals.ts";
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

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Agent switches", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("with Approvals off, posts no Approvals Check and no approval, and answers approve with one comment", async () => {
		instance = await TestInstance.start({ config: (c) => (c.agents = { approvals: "off" }) });
		const t = instance;
		t.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		// The override reads the Review, so a finished Review would evaluate the Policy again.
		t.forge.setPolicy("acme/app", {
			version: 1,
			mode: "enforce",
			rules: [{ ...rule("Routine", ["**"], "approves", 2), override: [{ if: "open-ship/code_review = pass", verdict: { seats: 1 } }] }],
		});
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 1 });
		t.lens.replyWithFindings([]);

		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		await t.sendComment(pr, "@open-ship approve");
		await t.sendComment(pr, "@open-ship approvals rerun");
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.settle();
		await pause(200);

		expect(t.forge.checks("acme/app").filter((c) => c.name === "Open Ship Approvals")).toEqual([]);
		expect(t.forge.approvals("acme/app", 1)).toEqual([]);
		const comments = t.forge.comments("acme/app", 1).filter((c) => !c.body.startsWith("@open-ship"));
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toContain("Approvals is off");
		expect(comments[0]!.body).toContain("agents.approvals");
	});

	/** Stop the Instance, turn `agent` off in its Instance config, and boot it again on the same storage. */
	async function turnOff(t: TestInstance, agent: string): Promise<void> {
		await t.stop();
		const config = parse(await readFile(t.configPath, "utf8")) as Record<string, unknown>;
		config.agents = { [agent]: "off" };
		await writeFile(t.configPath, stringify(config));
		await t.boot();
	}

	it("with Approvals turned off, an Approvals Run that sleeps for max_age wakes and writes nothing", async () => {
		instance = await TestInstance.start();
		const t = instance;
		t.forge.setPolicy("acme/app", {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Code", paths: ["**"], verdict: { open_ship: "approves", seats: [{ count: 1, from: ["humans", "!pr/authors"] }], max_age: "1h" } }],
		});
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 1 });
		await t.sendPullRequest("opened", pr);
		await t.sendReview(pr, { author: "maintainer", state: "approved" });
		await t.approvalsCheck(pr, "Passed and approved by Open Ship");

		await turnOff(t, "approvals");
		t.clock.advance(61 * 60_000);
		await t.settle();
		await pause(300);

		expect((await t.approvalsCheck(pr)).output?.title).toBe("Passed and approved by Open Ship");
		expect(t.forge.approvals("acme/app", 1).map((a) => a.state)).toEqual(["approved"]);
	});

	it("with Approvals turned off, a closed pull request starts no evaluation of the pull requests withheld with it", async () => {
		instance = await TestInstance.start();
		const t = instance;
		t.forge.setPolicy("acme/app", { version: 1, mode: "enforce", rules: [rule("Routine", ["**"], "approves")] });
		const shared = "shared".padEnd(40, "0");
		const first = t.forge.addPullRequest({ repo: "acme/app", number: 1, headSha: shared, headRef: "one" });
		const second = t.forge.addPullRequest({ repo: "acme/app", number: 2, headSha: shared, headRef: "two" });
		await t.sendPullRequest("opened", first);
		await t.sendPullRequest("opened", second);
		const withheld = "Withheld: another open pull request has the same head commit";
		await t.approvalsCheck(first, withheld);
		await t.approvalsCheck(second, withheld);

		await turnOff(t, "approvals");
		await t.sendPullRequest("closed", t.forge.close(first));
		await t.settle();
		await pause(300);

		expect((await t.approvalsCheck(second)).output?.title).toBe(withheld);
		expect(t.forge.approvals("acme/app", 2)).toEqual([]);
	});

	it("with Review off, starts no Review, and answers a review Command with one comment", async () => {
		instance = await TestInstance.start({ config: (c) => (c.agents = { review: "off" }) });
		const t = instance;
		t.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		// A Policy that reads the Review asks for one, and gets none.
		t.forge.setPolicy("acme/app", {
			version: 1,
			mode: "enforce",
			rules: [{ ...rule("Routine", ["**"], "approves", 2), override: [{ if: "open-ship/code_review = pass", verdict: { seats: 1 } }] }],
		});
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 2 });
		const draft = t.forge.addPullRequest({ repo: "acme/app", number: 3, draft: true });

		await t.sendPullRequest("opened", pr);
		await t.sendPullRequest("opened", draft);
		await t.sendComment(pr, "@open-ship review");
		await t.sendComment(pr, "@open-ship review always");
		await t.approvalsCheck(pr);
		await pause(300);

		expect(t.forge.checks("acme/app").filter((c) => c.name === "Open Ship Review")).toEqual([]);
		expect(t.lens.calls).toBe(0);
		const comments = t.forge.comments("acme/app", 2).filter((c) => !c.body.startsWith("**Open Ship Approvals**"));
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toContain("Review is off");
		// No tip about the draft either: no Review was expected.
		expect(t.forge.comments("acme/app", 3).filter((c) => !c.body.startsWith("**Open Ship Approvals**"))).toEqual([]);
	});

	it("with the Steward off, starts no session, and answers the Command and the label with one comment", async () => {
		instance = await TestInstance.start({ config: (c) => (c.agents = { steward: "off" }) });
		const t = instance;
		t.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "on" } });
		const automatic = t.forge.addPullRequest({ repo: "acme/app", number: 4 });
		const asked = t.forge.addPullRequest({ repo: "acme/app", number: 5 });

		await t.sendPullRequest("opened", automatic);
		await t.sendComment(asked, "@open-ship steward");
		await t.sendLabel("labeled", asked, "open-ship-steward");
		await pause(300);

		expect(t.forge.comments("acme/app", 4)).toEqual([]);
		const comments = t.forge.comments("acme/app", 5).filter((c) => !c.body.startsWith("@open-ship"));
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toContain("Steward is off");
		expect(t.steward.calls).toBe(0);
	});

	it("with the Steward off, answers stop, its aliases and an instruction with the one comment", async () => {
		instance = await TestInstance.start({ config: (c) => (c.agents = { steward: "off" }) });
		const t = instance;
		t.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "manual" } });
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 6 });

		for (const command of ["stop", "steward stop", "unwatch", "watch stop", "watch", "fix the failing test"]) {
			await t.sendComment(pr, `@open-ship ${command}`);
		}
		await pause(300);

		const comments = t.forge.comments("acme/app", 6).filter((c) => !c.body.startsWith("@open-ship"));
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toContain("Steward is off");
		expect(t.steward.calls).toBe(0);
	});

	it("with the Steward turned off, stop still ends a session that started before, and the one comment says so", async () => {
		instance = await TestInstance.start();
		const t = instance;
		t.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "manual" } });
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 7 });
		await t.sendComment(pr, "@open-ship steward");
		await t.forge.waitFor((f) => f.comments("acme/app", 7).some((c) => /waits for/i.test(c.body)));
		await pause(200);

		await turnOff(t, "steward");
		await t.sendComment(pr, "@open-ship stop");
		await t.forge.waitFor((f) => f.comments("acme/app", 7).some((c) => /ended the session/.test(c.body)));

		const off = t.forge.comments("acme/app", 7).filter((c) => c.body.includes("Steward is off"));
		expect(off).toHaveLength(1);
		expect(off[0]!.body).toContain("`@open-ship stop` ends it");
	});

	it("refuses an Agent switch other than on or off", async () => {
		await expect(TestInstance.start({ config: (c) => (c.agents = { review: "maybe" }) })).rejects.toThrow(
			"agents.review: must be one of: on, off",
		);
		await expect(TestInstance.start({ config: (c) => (c.agents = { classifier: "off" }) })).rejects.toThrow("agents.classifier: unknown key");
		await expect(TestInstance.start({ config: (c) => (c.tips = "quiet") })).rejects.toThrow("tips: must be one of: on, off");
	});
});

describe("Tip comments", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("with tips off, posts no tip on a draft or a fork pull request", async () => {
		instance = await TestInstance.start({ config: (c) => (c.tips = "off") });
		const t = instance;
		t.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const draft = t.forge.addPullRequest({ repo: "acme/app", number: 6, draft: true });
		const fork = t.forge.addPullRequest({ repo: "acme/app", number: 7, headRepo: "contributor/app", author: "contributor" });

		await t.sendPullRequest("opened", draft);
		await t.sendPullRequest("opened", fork);
		await t.settle();

		expect(t.forge.comments("acme/app", 6)).toEqual([]);
		expect(t.forge.comments("acme/app", 7)).toEqual([]);
	});
});

import { afterEach, describe, expect, it } from "vitest";
import { type FakePullRequest, forgeHttpError } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

const CONFIG_DIFF = `diff --git a/.open-ship/config.yml b/.open-ship/config.yml
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/.open-ship/config.yml
@@ -0,0 +1,3 @@
+review:
+  trigger: always
`;

describe("A pull request that changes the Repo config", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function open(number: number, config: string, fields: Partial<FakePullRequest> = {}) {
		const t = (instance = await TestInstance.start());
		const pr = t.forge.addPullRequest({ repo: "acme/app", number, diff: CONFIG_DIFF, ...fields });
		t.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", config);
		await t.sendPullRequest("opened", pr);
		return { t, pr };
	}

	it("gets a comment that lists each validation error", async () => {
		const { t } = await open(
			1,
			[
				"review:",
				"  trigger: always",
				"  level: extreme",
				"  colour: blue",
				"steward:",
				"  mode: sometimes",
				"spend_limits:",
				"  review: -5",
				"approvals: true",
			].join("\n"),
		);
		await t.forge.waitFor((f) => f.comments("acme/app", 1).length > 0);

		const [comment] = t.forge.comments("acme/app", 1);
		expect(comment!.body).toContain(".open-ship/config.yml");
		expect(comment!.body).toMatch(/6 errors/);
		for (const key of ["review.trigger", "review.level", "review.colour", "steward.mode", "spend_limits.review", "approvals"]) {
			expect(comment!.body).toContain(`\`${key}\``);
		}
		expect(comment!.body).toContain("once, every-push, manual");
	});

	it("names `steward.update_branch` and its values when the value is unknown", async () => {
		const { t } = await open(5, "steward:\n  update_branch: always\n");
		await t.forge.waitFor((f) => f.comments("acme/app", 5).length > 0);

		const [comment] = t.forge.comments("acme/app", 5);
		expect(comment!.body).toContain("`steward.update_branch`");
		expect(comment!.body).toContain("conflict, behind, never");
	});

	it("names `steward.sandbox_size` and its values when the value is unknown", async () => {
		const { t } = await open(6, "steward:\n  sandbox_size: small\n");
		await t.forge.waitFor((f) => f.comments("acme/app", 6).length > 0);

		const [comment] = t.forge.comments("acme/app", 6);
		expect(comment!.body).toContain("`steward.sandbox_size`");
		expect(comment!.body).toContain("standard, large");
	});

	it("reports a file that is not valid YAML", async () => {
		const { t } = await open(2, "review: [unclosed");
		await t.forge.waitFor((f) => f.comments("acme/app", 2).length > 0);

		expect(t.forge.comments("acme/app", 2)[0]!.body).toMatch(/not valid YAML/);
	});

	it("gets no comment when the new Repo config is valid", async () => {
		const { t } = await open(3, "review:\n  trigger: every-push\n  level: quick\nsteward:\n  mode: off\n  update_branch: behind\n");
		await t.settle();

		expect(t.forge.comments("acme/app", 3)).toEqual([]);
	});

	it("edits the same comment when a later push fixes the errors", async () => {
		const { t, pr } = await open(4, "review:\n  trigger: always\n");
		await t.forge.waitFor((f) => f.comments("acme/app", 4).length > 0);

		const fixed = t.forge.push(pr, { headSha: "fixed4".padEnd(40, "0") });
		t.forge.setFile("acme/app", fixed.headSha, ".open-ship/config.yml", "review:\n  trigger: manual\n");
		await t.sendPullRequest("synchronize", fixed);
		await t.forge.waitFor((f) => /is valid/.test(f.comments("acme/app", 4)[0]!.body));

		expect(t.forge.comments("acme/app", 4)).toHaveLength(1);
	});

	it("checks a draft or fork pull request too", async () => {
		const { t } = await open(5, "review:\n  trigger: always\n", { draft: true, headRepo: "contributor/app", author: "contributor" });
		await t.forge.waitFor((f) => f.comments("acme/app", 5).some((c) => c.body.includes("review.trigger")));
	});

	it("does not post the comment twice when the Instance stops right after posting it", async () => {
		const t = (instance = await TestInstance.start());
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 6, diff: CONFIG_DIFF });
		t.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "review:\n  trigger: always\n");
		const posting = t.forge.holdNext("postComment");
		await t.sendPullRequest("opened", pr);
		await posting.reached;

		const stopped = t.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		posting.release();
		await stopped;
		await t.boot();
		await t.settle();

		expect(t.forge.comments("acme/app", 6)).toHaveLength(1);
	});

	it("says in its comment that the check did not finish when a Forge write fails", async () => {
		const t = (instance = await TestInstance.start());
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 8, diff: CONFIG_DIFF });
		t.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "review:\n  trigger: always\n");
		t.forge.failNext("postComment", forgeHttpError(422, "Unprocessable Entity"));

		await t.sendPullRequest("opened", pr);
		await t.forge.waitFor((f) => f.comments("acme/app", 8).length > 0);
		await t.settle();

		const comments = t.forge.comments("acme/app", 8);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toContain("Repo config check did not finish: 422 Unprocessable Entity");
	});

	it("retries a transient Forge error and posts the error comment", async () => {
		const t = (instance = await TestInstance.start());
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 9, diff: CONFIG_DIFF });
		t.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", "review:\n  trigger: always\n");
		t.forge.failNext("postComment", forgeHttpError(502, "Server Error"));

		await t.sendPullRequest("opened", pr);
		// The retry waits on the Instance clock.
		const ticking = setInterval(() => t.clock.advance(60_000), 20);
		try {
			await t.forge.waitFor((f) => f.comments("acme/app", 9).some((c) => c.body.includes("review.trigger")));
		} finally {
			clearInterval(ticking);
		}

		expect(t.forge.comments("acme/app", 9)).toHaveLength(1);
		expect(t.forge.comments("acme/app", 9)[0]!.body).not.toMatch(/did not finish/);
	});

	it("does not use the invalid base branch config: no automatic Review starts", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setRepoConfig("acme/app", "review:\n  trigger: every-push\n  unknown: 1\n");
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 7 });

		await t.sendPullRequest("opened", pr);
		await t.settle();

		expect(t.forge.checks("acme/app").filter((c) => c.headSha === pr.headSha)).toEqual([]);
	});
});

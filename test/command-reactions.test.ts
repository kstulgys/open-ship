import { afterEach, describe, expect, it } from "vitest";
import { forgeHttpError } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

const REPO = "acme/app";
const MAINTAINER = "maintainer";

describe("Reactions on Commands", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function start(config: Record<string, unknown> = { review: { trigger: "manual" } }): Promise<TestInstance> {
		const t = (instance = await TestInstance.start());
		t.forge.setRepoConfig(REPO, config);
		t.forge.setPermission(REPO, MAINTAINER, "write");
		return t;
	}

	it("puts eyes on `@open-ship review` from a person with write access, and no reaction on it from a person without", async () => {
		const t = await start();
		t.forge.setPermission(REPO, "reader", "read");
		const pr = t.forge.addPullRequest({ repo: REPO, number: 1 });
		t.lens.replyWithFindings([]);

		const taken = await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await t.reviewCompleted(pr);
		const ignored = await t.sendComment(pr, "@open-ship review", { author: "reader" });
		await t.settle();

		expect(t.forge.reactions(REPO, taken.commentId)).toEqual(["eyes"]);
		expect(t.forge.reactions(REPO, ignored.commentId)).toEqual([]);
	});

	it("puts confused on `@open-ship steward` in a Repo with the Steward off, which gets the comment that says so", async () => {
		const t = await start({ review: { trigger: "manual" }, steward: { mode: "off" } });
		const pr = t.forge.addPullRequest({ repo: REPO, number: 2 });

		const sent = await t.sendComment(pr, "@open-ship steward", { author: MAINTAINER });
		await t.forge.waitFor((f) => f.reactions(REPO, sent.commentId).length > 0);

		expect(t.forge.reactions(REPO, sent.commentId)).toEqual(["confused"]);
		const comments = t.forge.comments(REPO, 2);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.body).toMatch(/Steward is off in this repository/);
	});

	it("puts confused on `@open-ship approvals resolve` with one known and one unknown Finding ID", async () => {
		const t = await start({ review: { trigger: "once" } });
		t.forge.setPolicy(REPO, {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Code", paths: ["**"], verdict: { open_ship: "comments", seats: 1 }, findings: { resolution: [MAINTAINER] } }],
		});
		t.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so an empty list sums to 1." }]);
		const pr = t.forge.addPullRequest({ repo: REPO, number: 3 });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		const id = /`(f-[0-9a-f]{8})`/.exec(t.forge.threads(REPO, 3)[0]?.comments[0]?.body ?? "")?.[1];
		expect(id).toBeDefined();

		const sent = await t.sendComment(pr, `@open-ship approvals resolve ${id} f-00000000`, { author: MAINTAINER });
		await t.forge.waitFor((f) => f.reactions(REPO, sent.commentId).length > 0);

		expect(t.forge.reactions(REPO, sent.commentId)).toEqual(["confused"]);
		expect(t.forge.threads(REPO, 3)[0]?.resolved).toBe(false);
	});

	it("leaves the Command result as it was when the Forge refuses the reaction, and writes a log line", async () => {
		const t = await start();
		const pr = t.forge.addPullRequest({ repo: REPO, number: 4 });
		t.lens.replyWithFindings([]);
		t.forge.failNext("addReaction", forgeHttpError(403, "Resource not accessible by integration"));

		const sent = await t.sendComment(pr, "@open-ship review", { author: MAINTAINER });
		await t.reviewCompleted(pr);

		expect(t.forge.reactions(REPO, sent.commentId)).toEqual([]);
		expect(t.forge.checks(REPO).filter((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha)).toMatchObject([
			{ status: "completed", conclusion: "neutral" },
		]);
		expect(t.forge.reviews(REPO, 4)).toHaveLength(1);
		expect(t.logs.some((line) => line.includes("eyes") && line.includes(`comment ${sent.commentId}`))).toBe(true);
	});
});

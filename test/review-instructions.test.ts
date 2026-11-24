import { afterEach, describe, expect, it } from "vitest";
import { findingsMessage, systemText, userText } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

const RULE = "Do not report the starting value of a total.";

const REVIEW_MD_DIFF = `diff --git a/REVIEW.md b/REVIEW.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/REVIEW.md
@@ -0,0 +1 @@
+${RULE}
`;

describe("Review instructions", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	/** A Lens that follows the rule: it reports the starting value only when its request does not carry the rule. */
	async function start() {
		const t = (instance = await TestInstance.start());
		t.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const seen: string[] = [];
		t.lens.fallback((context) => {
			const text = `${systemText(context)}\n${userText(context)}`;
			seen.push(text);
			const findings = text.includes(RULE) ? [] : [{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }];
			return findingsMessage(findings);
		});
		return { t, seen };
	}

	it("follows a rule in REVIEW.md on the base branch", async () => {
		const { t } = await start();
		t.forge.setFile("acme/app", "main", "REVIEW.md", RULE);
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 1 });

		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);

		const [review] = t.forge.reviews("acme/app", 1);
		expect(review!.comments).toEqual([]);
		expect(review!.body).toMatch(/no findings/i);
	});
});

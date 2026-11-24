import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { TestInstance } from "./harness/test-instance.ts";

describe("The example Repo config", () => {
	it("is a valid Repo config: a pull request that adds it gets no error comment", async () => {
		const example = await readFile(new URL("../repo-config.example.yml", import.meta.url), "utf8");
		const t = await TestInstance.start();
		try {
			const pr = t.forge.addPullRequest({
				repo: "acme/app",
				number: 1,
				diff: "diff --git a/.open-ship/config.yml b/.open-ship/config.yml\n",
			});
			t.forge.setFile("acme/app", pr.headSha, ".open-ship/config.yml", example);
			await t.sendPullRequest("opened", pr);
			await t.settle();
			expect(t.forge.comments("acme/app", 1)).toEqual([]);
		} finally {
			await t.close();
		}
	});
});

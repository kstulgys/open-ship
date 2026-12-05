import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { findingsMessage } from "./harness/scripted-models.ts";
import { TestInstance } from "./harness/test-instance.ts";

// The hosting guide moves an Instance to a new host by copying its data volume. These tests do the same with the
// data folder and boot a new Instance on the copy, at another path: a Run keeps the paths of its files relative to the
// data folder.
describe("Restore of the data folder on a new host", () => {
	const instances: TestInstance[] = [];
	const backups: string[] = [];
	afterEach(async () => {
		for (const instance of instances.splice(0)) await instance.close();
		for (const backup of backups.splice(0)) await rm(backup, { recursive: true, force: true });
	});

	it("continues a Review that was in progress when the data folder was copied", async () => {
		const original = await TestInstance.start();
		instances.push(original);
		original.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = original.forge.addPullRequest({ repo: "acme/app", number: 21 });
		const lens = original.lens.hold();
		await original.sendPullRequest("opened", pr);
		await lens.reached;

		await original.stop();
		const backup = await original.backupData();
		backups.push(backup);
		await original.close();
		expect(original.forge.checks("acme/app")).toMatchObject([{ status: "in_progress" }]);

		let read = "";
		const restored = await TestInstance.start({
			forge: original.forge,
			restoreData: backup,
			prepare: (instance) => {
				// The Lens reads a file of the checkout, then reports a Finding.
				instance.lens.replyWithToolCall("read", { path: "src/sum.ts" });
				instance.lens.reply((context) => {
					const last = [...context.messages].reverse().find((m) => m.role === "toolResult");
					read = last?.role === "toolResult" ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
					return findingsMessage([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
				});
			},
		});
		instances.push(restored);
		expect(restored.dataDir).not.toBe(original.dataDir);
		await restored.reviewCompleted(pr);

		expect(read).toContain("let total = 1;");

		expect(restored.forge.checks("acme/app")).toMatchObject([
			{ name: "Open Ship Review", headSha: pr.headSha, status: "completed", conclusion: "neutral" },
		]);
		const reviews = restored.forge.reviews("acme/app", 21);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	});
});

import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { TestInstance } from "./harness/test-instance.ts";

// The hosting guide moves an Instance to a new host by copying its data volume. These tests do the same with the
// data folder and boot a new Instance on the copy. The image mounts the volume at /data on every host, so the copy
// goes to the same path: a Review in progress keeps the absolute path of its checkout in its Run state.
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

		const restored = await TestInstance.start({
			config: (config) => {
				config.data_dir = original.dataDir;
			},
			forge: original.forge,
			restoreData: backup,
			prepare: (instance) =>
				instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]),
		});
		instances.push(restored);
		await restored.reviewCompleted(pr);

		expect(restored.forge.checks("acme/app")).toMatchObject([
			{ name: "Open Ship Review", headSha: pr.headSha, status: "completed", conclusion: "neutral" },
		]);
		const reviews = restored.forge.reviews("acme/app", 21);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	});
});

import { afterEach, describe, expect, it } from "vitest";
import type { Usage } from "@earendil-works/pi-ai";
import { reviewRunName } from "../src/review/review.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

const PRICES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

/** The Spend that a list of model replies reported: the sum of their tokens and costs. */
function reported(usages: readonly Usage[]) {
	const sum = (pick: (u: Usage) => number) => usages.reduce((total, u) => total + pick(u), 0);
	return {
		input: sum((u) => u.input),
		output: sum((u) => u.output),
		cacheRead: sum((u) => u.cacheRead),
		cacheWrite: sum((u) => u.cacheWrite),
		totalTokens: sum((u) => u.totalTokens),
		cost: sum((u) => u.cost.total),
	};
}

function runOf(pr: FakePullRequest): string {
	const [owner, name] = pr.repo.split("/") as [string, string];
	return reviewRunName({ owner, name }, pr.number, pr.headSha);
}

describe("Spend ledger", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("records the tokens and the cost that the model reports against the Run, Agent, Repo and month", async () => {
		instance = await TestInstance.start();
		instance.now = new Date("2026-11-20T10:00:00Z");
		instance.lens.prices = PRICES;
		instance.verifier.prices = PRICES;
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 1 });
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		const usages = [...instance.lens.usages, ...instance.verifier.usages];
		expect(instance.verifier.usages).toHaveLength(1);
		const expected = reported(usages);
		expect(expected.totalTokens).toBeGreaterThan(0);
		expect(expected.cost).toBeGreaterThan(0);

		const run = instance.spend.run(runOf(pr));
		expect(run).toEqual({ ...expected, cost: expect.closeTo(expected.cost, 12) });
		const month = instance.spend.total({ month: "2026-11", repo: "acme/app", agent: "review" });
		expect(month).toEqual(run);
		expect(instance.spend.total({ month: "2026-11", repo: "acme/app", agent: "steward" }).totalTokens).toBe(0);
	});
});

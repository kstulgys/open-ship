// Steward labels, the opt-out marker and the Command aliases (spec: ship-parity, gaps G11 to G13).
import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { TestInstance } from "./harness/test-instance.ts";

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const DAY = 24 * 60 * 60 * 1000;
const WATCHED = "open-ship-steward";
const WORKING = "open-ship-steward-working";
const BOT = { author: "open-ship[bot]", authorType: "Bot" } as const;

function gitPullRequest(instance: TestInstance, number: number, extra: Partial<FakePullRequest> = {}): Promise<FakePullRequest> {
	return instance.forge.addGitPullRequest(
		{ repo: "acme/app", number, ...extra },
		{ base: { "src/sum.ts": BASE_SUM, "README.md": "# app\n" }, head: { "src/sum.ts": BROKEN_SUM } },
	);
}

function commentsMatching(instance: TestInstance, pr: FakePullRequest, pattern: RegExp): number {
	return instance.forge.comments(pr.repo, pr.number).filter((c) => pattern.test(c.body)).length;
}

async function waiting(instance: TestInstance, pr: FakePullRequest, count = 1): Promise<void> {
	await instance.forge.waitFor(() => commentsMatching(instance, pr, /waits for/i) >= count);
	await pause(200);
}

function labels(instance: TestInstance, pr: FakePullRequest): readonly string[] {
	return instance.forge.labels(pr.repo, pr.number);
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("The Steward labels", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("adds `open-ship-steward` when `@open-ship steward` starts a session", async () => {
		instance = await TestInstance.start();
		const pr = await gitPullRequest(instance, 201);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);
		expect(labels(instance, pr)).toEqual([WATCHED]);
	});
});

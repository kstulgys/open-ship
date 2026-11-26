import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { checkOutput } from "../src/review/findings.ts";
import { TestInstance } from "./harness/test-instance.ts";

describe("Review on a new pull request", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("posts a neutral Open Ship Review check, a review with a summary, and one inline comment per Finding", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 7 });
		instance.lens.replyWithFindings([
			{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so sum([]) returns 1. Start it at 0." },
			{ path: "src/sum.ts", line: 3, body: "The loop variable shadows nothing but could be const. Fine as is." },
		]);

		const response = await instance.sendPullRequest("opened", pr);
		expect(response.status).toBe(202);
		await instance.reviewCompleted(pr);

		const checks = instance.forge.checks("acme/app");
		expect(checks).toHaveLength(1);
		expect(checks[0]).toMatchObject({
			name: "Open Ship Review",
			headSha: pr.headSha,
			status: "completed",
			conclusion: "neutral",
		});

		const reviews = instance.forge.reviews("acme/app", 7);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]!.commitId).toBe(pr.headSha);
		expect(reviews[0]!.body).toMatch(/2 findings/);
		expect(reviews[0]!.comments).toEqual([
			{ path: "src/sum.ts", line: 2, body: expect.stringContaining("returns 1") },
			{ path: "src/sum.ts", line: 3, body: expect.stringContaining("could be const") },
		]);
	});

	it("posts a summary review and a neutral check when the Lens finds nothing", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 8 });
		instance.lens.replyWithFindings([]);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(instance.forge.checks("acme/app")).toMatchObject([{ conclusion: "neutral" }]);
		const reviews = instance.forge.reviews("acme/app", 8);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]!.body).toMatch(/no findings/i);
		expect(reviews[0]!.comments).toEqual([]);
	});
});

describe("A Review whose model fails", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("names the authentication error of a Lens in the Check summary, with no key in it", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 9 });
		instance.lens.reply(
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key sk-ant-api03-FAKEfakeFAKE0123456789abcdefFAKE"}}',
			}),
		);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		const [check] = instance.forge.checks("acme/app");
		expect(check!.output!.title).toBe("Review did not finish");
		expect(check!.output!.summary).toContain("Authentication error");
		expect(check!.output!.summary).toContain("invalid x-api-key");
		expect(check!.output!.summary).not.toContain("FAKEfakeFAKE");
	});

	it("names the authentication error of a verifier in the Check summary and keeps its Candidate finding", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 10 });
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so sum([]) returns 1." }]);
		instance.verifier.reply(
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key sk-ant-api03-FAKEfakeFAKE0123456789abcdefFAKE"}}',
			}),
		);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		const [check] = instance.forge.checks("acme/app");
		expect(check!.output!.title).toBe("1 finding: 1 Important");
		expect(check!.output!.summary).toContain("src/sum.ts:2");
		expect(check!.output!.summary).toContain("Authentication error");
		expect(check!.output!.summary).toContain("invalid x-api-key");
		expect(check!.output!.summary).not.toContain("FAKEfakeFAKE");
		const [review] = instance.forge.reviews("acme/app", 10);
		expect(review!.comments).toEqual([{ path: "src/sum.ts", line: 2, body: expect.stringContaining("returns 1") }]);
	});

	it("gives one line for several verifiers with the same error", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 11 });
		instance.lens.replyWithFindings([
			{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so sum([]) returns 1." },
			{ path: "src/sum.ts", line: 3, body: "The loop skips the last item." },
		]);
		instance.verifier.fallback(() =>
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
			}),
		);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		const [check] = instance.forge.checks("acme/app");
		expect(check!.output!.title).toBe("2 findings: 2 Important");
		expect(check!.output!.summary.match(/Authentication error/g)).toHaveLength(1);
	});

	it("adds no error line when the verifier gives a verdict", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 12 });
		instance.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1, so sum([]) returns 1." }]);
		instance.verifier.judge(() => "confirmed");

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		const [check] = instance.forge.checks("acme/app");
		expect(check!.output!.title).toBe("1 finding: 1 Important");
		expect(check!.output!.summary).not.toContain("failed");
		expect(check!.output!.summary).not.toContain("verdict");
	});
});

describe("The Check summary with verifier errors", () => {
	it("does not say that a Candidate finding was kept when no Findings are left", () => {
		const { summary } = checkOutput([], "a".repeat(40), [], undefined, ["Authentication error: invalid key"]);
		expect(summary).toContain("A verifier gave no verdict. The model call failed:");
		expect(summary).not.toContain("kept the Candidate finding");
		expect(summary).toContain("- Authentication error: invalid key");
	});
});

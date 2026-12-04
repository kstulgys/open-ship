import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { isPaymentRequired } from "../src/models/models.ts";
import { TestInstance } from "./harness/test-instance.ts";


// A model provider answers HTTP 402 when the account that pays for the model calls has reached its payment limit.
const PAYMENT_REQUIRED = '402 {"error":{"code":"instance_budget_exhausted","message":"The budget of this instance is exhausted."}}';

function refused() {
	return fauxAssistantMessage("", { stopReason: "error", errorMessage: PAYMENT_REQUIRED });
}

function pause(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("A Review whose model provider answers 402", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("stops with the model payment limit message on the Check and makes no retry", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 40 });
		instance.lens.fallback(refused);

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);
		await pause(300);

		expect(instance.lens.calls).toBe(1);
		expect(instance.verifier.calls).toBe(0);
		expect(instance.forge.reviews("acme/app", 40)).toEqual([]);
		const [check] = instance.forge.checks("acme/app");
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral", output: { title: "Stopped: model payment limit reached" } });
		expect(check!.output!.summary).toContain("Open Ship stopped this Review: the model payment limit is reached");
		expect(check!.output!.summary).not.toContain("scripted");
		expect(check!.output!.summary).not.toContain("instance_budget_exhausted");
		const [comment] = instance.forge.comments("acme/app", 40);
		expect(comment!.body).toContain("stopped this Review: the model payment limit is reached");
	});
});

const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM =
	"export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";
const PAUSED = /\*\*Open Ship Steward\*\* paused/;

function commentsMatching(instance: TestInstance, pr: FakePullRequest, pattern: RegExp): number {
	return instance.forge.comments(pr.repo, pr.number).filter((c) => pattern.test(c.body)).length;
}

describe("A Lens whose answer text looks like a 402 refusal", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("does not stop the Review at the model payment limit: only a refusal of the provider does", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 47 });
		// The model writes the text that the Instance once used to tell the Run about a refused payment.
		instance.lens.reply(fauxAssistantMessage("Open Ship model error: 402 Payment Required (billing): no credit"));

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);
		await pause(300);

		const [check] = instance.forge.checks("acme/app");
		expect(check!.output!.title).not.toBe("Stopped: model payment limit reached");
		const bodies = instance.forge.comments("acme/app", 47).map((c) => c.body);
		expect(bodies.join("\n")).not.toContain("model payment limit");
	});
});

describe("The 402 check of a model error", () => {
	it.each([
		'402 {"error":{"message":"no credit"}}',
		"Error: 402 Payment Required",
		"Request failed with status 402",
		"Request failed with status code 402",
		'{"status":402,"message":"budget"}',
		"upstream answered (402)",
		"HTTP 402",
		"payment_required",
	])("finds 402 in %s", (text) => {
		expect(isPaymentRequired(text)).toBe(true);
	});

	it.each(["503 Service Unavailable", "the prompt has 4021 tokens", "request id ab402cd", "Provider returned error"])("finds no 402 in %s", (text) => {
		expect(isPaymentRequired(text)).toBe(false);
	});
});

describe("A model call that the provider refuses with 402 and text that looks transient", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function reviewStopsAfterOneCall(t: TestInstance, number: number): Promise<void> {
		t.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = t.forge.addPullRequest({ repo: "acme/app", number });
		await t.sendPullRequest("opened", pr);
		await t.reviewCompleted(pr);
		await pause(300);
		expect(t.lens.calls).toBe(1);
		const [check] = t.forge.checks("acme/app");
		expect(check).toMatchObject({ status: "completed", conclusion: "neutral", output: { title: "Stopped: model payment limit reached" } });
	}

	it("is not tried again when the text says 402 Provider returned error", async () => {
		const t = (instance = await TestInstance.start());
		t.lens.fallback(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "402 Provider returned error" }));
		await reviewStopsAfterOneCall(t, 45);
	});

	it("is not tried again when only the status of the response says 402", async () => {
		const t = (instance = await TestInstance.start());
		t.lens.fallback(() => ({
			...fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider returned error" }),
			diagnostics: [{ type: "provider_error", timestamp: 0, details: { status: 402 } }],
		}));
		await reviewStopsAfterOneCall(t, 46);
	});
});

describe("A Steward session whose model provider answers 402", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("is Paused, makes no retry, and works again at the next event when the provider answers", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" } });
		const i = instance;
		const pr = await i.forge.addGitPullRequest(
			{ repo: "acme/app", number: 41 },
			{ base: { "src/sum.ts": BASE_SUM, "README.md": "# app\n" }, head: { "src/sum.ts": BROKEN_SUM } },
		);
		i.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		i.steward.reply(refused());

		await i.sendComment(pr, "@open-ship steward");
		await i.forge.waitFor(() => commentsMatching(i, pr, PAUSED) === 1);
		await i.forge.waitFor((f) => !f.labels(pr.repo, pr.number).includes("open-ship-steward-working"));
		await pause(300);

		expect(i.steward.calls).toBe(1);
		const [paused] = i.forge.comments(pr.repo, pr.number).filter((c) => PAUSED.test(c.body));
		expect(paused!.body).toContain("paused: the model payment limit is reached");
		expect(paused!.body).not.toContain("scripted");
		expect(paused!.body).not.toContain("instance_budget_exhausted");
		expect(i.forge.labels(pr.repo, pr.number)).toEqual(["open-ship-steward"]);

		// The provider answers again: a push wakes the session, and it fixes the failing check it held.
		i.steward.replyWithToolCall("edit", { path: "src/sum.ts", edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }] });
		i.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
		i.steward.replyWithToolCall("finish_steward", { summary: "The total started at 1. It starts at 0 now." });
		await i.sendPullRequest("synchronize", pr);
		await i.forge.waitFor((f) => f.pushes.length === 1 && i.steward.pending === 0);
		const commits = await i.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
		expect(commits[0]).toMatchObject({ subject: "Start the sum at 0" });
		expect(commentsMatching(i, pr, PAUSED)).toBe(1);
		expect(commentsMatching(i, pr, /ended the session|stopped/)).toBe(0);
	});
});

describe("A model call that the provider refuses with another status", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("is tried again after a 5xx answer once the Instance clock moves 1 second, and the Review finishes", async () => {
		instance = await TestInstance.start();
		const i = instance;
		i.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = i.forge.addPullRequest({ repo: "acme/app", number: 42 });
		i.lens.reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }));
		i.lens.replyWithFindings([]);

		await i.sendPullRequest("opened", pr);
		await i.forge.waitFor(() => i.lens.calls === 1);
		// The wait before the next call runs on the Instance clock: real time alone does not end it.
		await pause(1_500);
		expect(i.lens.calls).toBe(1);
		i.clock.advance(1_000);
		await i.reviewCompleted(pr);

		expect(instance.lens.calls).toBe(2);
		const [check] = instance.forge.checks("acme/app");
		expect(check!.output!.title).not.toMatch(/Stopped|did not finish/);
		expect(instance.forge.reviews("acme/app", 42)).toHaveLength(1);
	});

	it("finishes the Review when the Instance restarts while it waits to try a 5xx call again", async () => {
		instance = await TestInstance.start();
		const i = instance;
		i.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = i.forge.addPullRequest({ repo: "acme/app", number: 48 });
		i.lens.reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }));

		await i.sendPullRequest("opened", pr);
		await i.forge.waitFor(() => i.lens.calls === 1);
		await i.stop();
		i.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		await i.boot();
		i.clock.advance(1_000);
		await i.reviewCompleted(pr);

		expect(i.lens.calls).toBe(2);
		expect(i.forge.checks("acme/app")).toMatchObject([{ status: "completed", conclusion: "neutral" }]);
		expect(i.forge.reviews("acme/app", 48)[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	});

	it("ends the Review with the model error after a 4xx answer, as before", async () => {
		instance = await TestInstance.start();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 43 });
		instance.lens.reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: '400 {"error":{"message":"invalid_request: bad tool schema"}}' }));

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		expect(instance.lens.calls).toBe(1);
		const [check] = instance.forge.checks("acme/app");
		expect(check!.output!.title).toBe("Review did not finish");
		expect(check!.output!.summary).toContain("Request error");
	});
});

describe("A Classifier run whose model provider answers 402", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("ends with the model payment limit message and makes no retry", async () => {
		const t = (instance = await TestInstance.start());
		t.forge.setPolicy("acme/app", {
			version: 1,
			mode: "enforce",
			rules: [{ purpose: "Low risk only", paths: ["**"], if: "repo/change_risk = low", verdict: { open_ship: "comments", seats: 1 } }],
		});
		t.forge.setClassifier("acme/app", "change_risk", {
			version: 1,
			description: "How risky is this change to ship?",
			model: "classifier",
			prompt: "Rate how risky this change is to ship.",
			outputs: { risk: { type: "ordinal", values: ["low", "medium", "high"] } },
		});
		t.classifier.fallback(refused);
		const pr = t.forge.addPullRequest({ repo: "acme/app", number: 44 });
		await t.sendPullRequest("opened", pr);

		const check = await t.approvalsCheck(pr, "A classifier had no result");
		await pause(300);

		expect(t.classifier.calls).toBe(1);
		expect(check.output?.summary).toContain("`repo/change_risk`: no result (error): the model payment limit is reached");
		expect(check.output?.summary).not.toContain("instance_budget_exhausted");
		const bodies = t.forge.comments("acme/app", 44).map((c) => c.body);
		expect(bodies).toContainEqual(expect.stringContaining("stopped a Classifier run: the model payment limit is reached"));
	});
});

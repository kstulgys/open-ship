// Steward labels, the opt-out marker and the Command aliases (spec: ship-parity, gaps G11 to G13).
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakePullRequest, forgeHttpError } from "./harness/fake-forge.ts";
import { type Runtime, RUNTIMES, TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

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

describe.each(RUNTIMES)("The Steward labels (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("adds `open-ship-steward` when `@open-ship steward` starts a session", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 201);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);
		expect(labels(instance, pr)).toEqual([WATCHED]);
	});
});
describe.each(RUNTIMES)("The Steward labels after a session ends (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const ends = [
		{ name: "`@open-ship stop`", end: (i: TestInstance, pr: FakePullRequest) => i.sendComment(pr, "@open-ship stop"), says: /ended the session/ },
		{ name: "the pull request closing", end: (i: TestInstance, pr: FakePullRequest) => i.sendPullRequest("closed", i.forge.close(pr)), says: undefined },
		{
			name: "a person removing the label",
			end: async (i: TestInstance, pr: FakePullRequest) => {
				await i.forge.removeLabel({ repo: { owner: "acme", name: "app" }, number: pr.number }, WATCHED);
				return i.sendLabel("unlabeled", pr, WATCHED);
			},
			says: /label was removed/,
		},
	];

	for (const c of ends) {
		it(`are both gone at ${c.name}`, async () => {
			instance = await startOn();
			const pr = await gitPullRequest(instance, 211);
			await instance.sendComment(pr, "@open-ship steward");
			await waiting(instance, pr);
			expect(labels(instance, pr)).toEqual([WATCHED]);

			await c.end(instance, pr);
			if (c.says) await instance.forge.waitFor(() => commentsMatching(instance!, pr, c.says!) === 1);
			await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
			expect(labels(instance, pr)).toEqual([]);
		});
	}

	it("are both gone after 7 days with no activity", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 212);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		instance.clock.advance(7 * DAY + 60_000);
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /after 7 days with no activity/) === 1);
		await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
	});

	it("are both gone when the Spend limit stops a round", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { steward: { mode: "manual" }, spend_limits: { steward_per_pull_request: 0.000001 } });
		instance.steward.prices = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
		const pr = await gitPullRequest(instance, 213);
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		for (let i = 0; i < 5; i++) instance.steward.replyWithToolCall("read", { path: "src/sum.ts" });
		instance.steward.replyWithToolCall("finish_steward", { summary: "Read the file five times." });

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /Spend limit/) === 1);
		await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
	});

	it("are both gone when a round fails with an error", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 214);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		// The round creates its Sandbox, then fails to read the project instructions from the base branch.
		instance.forge.failReads("AGENTS.md", "Forge answered 502 Bad Gateway");
		await instance.sendComment(pr, "@open-ship add a CHANGELOG.md entry for this fix");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /502 Bad Gateway/) === 1);
		await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
	});
});
describe.each(RUNTIMES)("The `open-ship-steward-working` label (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("is on the pull request while a round runs and gone after it", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 221);
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		let during: readonly string[] = [];
		instance.steward.reply(() => {
			during = labels(instance!, pr);
			return fauxAssistantMessage([fauxToolCall("finish_steward", { summary: "Nothing to change." })], { stopReason: "toolUse" });
		});

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /pushed no change/) === 1);
		await instance.forge.waitFor(() => !labels(instance!, pr).includes(WORKING));

		expect(during).toEqual([WATCHED, WORKING]);
		expect(labels(instance, pr)).toEqual([WATCHED]);
	});

	it("is gone after a round whose model call fails, and the session goes on", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 222);
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		instance.steward.reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 Overloaded" }));

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /pushed no change/) === 1);
		await instance.forge.waitFor(() => !labels(instance!, pr).includes(WORKING));
		expect(labels(instance, pr)).toEqual([WATCHED]);
	});

	it("is gone when a round fails with an error", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 223);
		instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
		// The round adds the label and creates its Sandbox, then fails to read the project instructions.
		instance.forge.failReads("AGENTS.md", "Forge answered 502 Bad Gateway");

		await instance.sendComment(pr, "@open-ship steward");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /502 Bad Gateway/) === 1);
		await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
		expect(instance.steward.calls).toBe(0);
	});
});
describe.each(RUNTIMES)("Open Ship's own label changes (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("neither start a second session nor stop the running one", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 231);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);

		// GitHub sends the label changes of the App with a Bot sender.
		await instance.sendLabel("labeled", pr, WATCHED, BOT);
		await instance.sendLabel("unlabeled", pr, WORKING, BOT);
		await instance.sendLabel("unlabeled", pr, WATCHED, BOT);
		await pause(300);
		expect(commentsMatching(instance, pr, /waits for|ended the session|label was removed/)).toBe(1);

		// The session still runs: `@open-ship stop` ends it.
		await instance.sendComment(pr, "@open-ship stop");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /`@open-ship stop` ended the session/) === 1);
	});

	it("do not start a session after one ended", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 232);
		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);
		await instance.sendComment(pr, "@open-ship stop");
		await instance.forge.waitFor(() => labels(instance!, pr).length === 0);

		await instance.sendLabel("unlabeled", pr, WATCHED, BOT);
		await instance.sendLabel("labeled", pr, WATCHED, BOT);
		await pause(500);
		expect(commentsMatching(instance, pr, /waits for/)).toBe(1);
		expect(labels(instance, pr)).toEqual([]);
	});
});

describe.each(RUNTIMES)("A label that the Forge refuses (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("is logged, and the session goes on", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 241);
		instance.forge.failNext("addLabel", forgeHttpError(403, "Resource not accessible by integration"));

		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);
		expect(labels(instance, pr)).toEqual([]);
		expect(instance.logs.some((line) => line.includes(`could not add the ${WATCHED} label`))).toBe(true);

		await instance.sendComment(pr, "@open-ship stop");
		await instance.forge.waitFor(() => commentsMatching(instance!, pr, /`@open-ship stop` ended the session/) === 1);
	});
});
describe.each(RUNTIMES)("The opt-out marker in the pull request description (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	const OPTED_OUT = "Fixes the sum.\n\n<!-- open-ship-steward-disable -->\n";

	it("stops the start by `steward.mode: on`, and `@open-ship steward` still starts a session", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "on" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 251, body: OPTED_OUT });
		const other = instance.forge.addPullRequest({ repo: "acme/app", number: 252 });

		await instance.sendPullRequest("opened", pr);
		await instance.sendPullRequest("opened", other);
		await waiting(instance, other);
		await pause(300);
		expect(instance.forge.comments("acme/app", 251)).toEqual([]);
		expect(labels(instance, pr)).toEqual([]);

		await instance.sendComment(pr, "@open-ship steward");
		await waiting(instance, pr);
		expect(labels(instance, pr)).toEqual([WATCHED]);
	});

	it("does not stop a start by the label", async () => {
		instance = await startOn();
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, steward: { mode: "on" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 253, body: OPTED_OUT });

		await instance.sendPullRequest("ready_for_review", pr);
		await pause(300);
		expect(instance.forge.comments("acme/app", 253)).toEqual([]);

		await instance.sendLabel("labeled", pr, WATCHED);
		await waiting(instance, pr);
	});
});
describe.each(RUNTIMES)("The Steward Command aliases (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("`@open-ship watch` starts a session, as `@open-ship steward` does", async () => {
		instance = await startOn();
		const pr = await gitPullRequest(instance, 261);
		await instance.sendComment(pr, "@open-ship watch");
		await waiting(instance, pr);
		expect(labels(instance, pr)).toEqual([WATCHED]);
	});

	for (const alias of ["steward stop", "unwatch", "watch stop"]) {
		it(`\`@open-ship ${alias}\` ends a session, as \`@open-ship stop\` does`, async () => {
			instance = await startOn();
			const pr = await gitPullRequest(instance, 262);
			await instance.sendComment(pr, "@open-ship steward");
			await waiting(instance, pr);

			await instance.sendComment(pr, `@open-ship ${alias}`);
			await instance.forge.waitFor(() => commentsMatching(instance!, pr, /ended the session/) === 1);
			await instance.forge.waitFor(() => labels(instance!, pr).length === 0);
			// The alias is a Command, not an instruction: no reply says that no session took it.
			await instance.sendComment(pr, `@open-ship ${alias}`);
			await pause(300);
			expect(commentsMatching(instance, pr, /no Steward session/)).toBe(0);
		});
	}
});

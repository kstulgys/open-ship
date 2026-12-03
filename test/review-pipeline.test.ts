import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { findingsMessage, type ScriptedContext, toolNames, toolResults } from "./harness/scripted-models.ts";
import { type ConfigObject, TestInstance, RUNTIMES, type Runtime, type TestInstanceOptions } from "./harness/test-instance.ts";

/** The runtime of the test that runs now: each `describe.each(RUNTIMES)` sets it. */
let currentRuntime: Runtime = "old";
const startOn = (options: TestInstanceOptions = {}) => TestInstance.start({ ...options, runtime: currentRuntime });
beforeEach(() => {
	currentRuntime = "old";
});

const SEVERITY_LINE = /<!-- open-ship-severity: (\{.*\}) -->$/;

function level(name: string, edit?: (config: ConfigObject) => void) {
	return {
		config: (config: ConfigObject) => {
			config.review = { level: name };
			edit?.(config);
		},
	};
}

describe.each(RUNTIMES)("Review pipeline (%s)", (runtime) => {
	beforeEach(() => {
		currentRuntime = runtime;
	});
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	async function review(pr: FakePullRequest) {
		await instance!.sendPullRequest("opened", pr);
		await instance!.reviewCompleted(pr);
		const reviews = instance!.forge.reviews(pr.repo, pr.number);
		expect(reviews).toHaveLength(1);
		const check = instance!.forge.checks(pr.repo).find((c) => c.headSha === pr.headSha)!;
		return { review: reviews[0]!, check, details: check.output?.summary ?? "" };
	}

	function severityCounts(details: string): unknown {
		const last = details.trimEnd().split("\n").at(-1) ?? "";
		const match = SEVERITY_LINE.exec(last);
		return match ? JSON.parse(match[1]!) : undefined;
	}

	describe("Review levels", () => {
		it("Quick runs one general Lens and verifies only Important Candidate findings", async () => {
			instance = await startOn(level("quick"));
			instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
			const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 1 });
			const lenses = instance.lens.findingsByLens({
				general: [
					{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1, so sum([]) is 1." },
					{ path: "src/sum.ts", line: 3, severity: "nit", body: "A reduce call reads better here." },
				],
			});
			const verified = instance.verifier.judge(() => "confirmed");

			const { review: posted } = await review(pr);

			expect(lenses).toEqual(["general"]);
			expect(verified.map((c) => c.line)).toEqual([2]);
			expect(posted.comments.map((c) => c.line)).toEqual([2, 3]);
		});

		it("Standard runs the general, correctness and security Lenses and verifies every Candidate finding", async () => {
			instance = await startOn(level("standard"));
			instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
			const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 2 });
			const lenses = instance.lens.findingsByLens({
				general: [{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1." }],
				security: [{ path: "src/sum.ts", line: 3, severity: "nit", body: "Validate the input length." }],
			});
			const verified = instance.verifier.judge(() => "confirmed");

			const { review: posted } = await review(pr);

			expect([...lenses].sort()).toEqual(["correctness", "general", "security"]);
			expect(verified.map((c) => c.line).sort()).toEqual([2, 3]);
			expect(posted.comments).toHaveLength(2);
		});

		it("uses Standard when the Instance config sets no Review level", async () => {
			instance = await startOn({ config: (c) => delete c.review });
			instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
			const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 3 });
			const lenses = instance.lens.findingsByLens({});

			await review(pr);

			expect([...lenses].sort()).toEqual(["correctness", "general", "security"]);
		});

		it("Deep adds the performance, concurrency and tests Lenses and verifies with the deep_verifier role", async () => {
			instance = await startOn(
				level("deep", (c) => {
					c.model_roles.deep_verifier = { provider: "scripted-deep_verifier", model: "scripted", credential: "scripted" };
				}),
			);
			instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
			const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 4 });
			const lenses = instance.lens.findingsByLens({
				concurrency: [{ path: "src/sum.ts", line: 3, severity: "important", body: "Two callers share the total." }],
			});
			const deepVerified = instance.deepVerifier.judge(() => "confirmed");

			const { review: posted } = await review(pr);

			expect([...lenses].sort()).toEqual(["concurrency", "correctness", "general", "performance", "security", "tests"]);
			expect(deepVerified).toHaveLength(1);
			expect(instance.verifier.calls).toBe(0);
			expect(posted.comments).toHaveLength(1);
		});

		it("Deep verifies with the verifier role when the Instance config maps no deep_verifier", async () => {
			instance = await startOn(level("deep"));
			instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
			const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 5 });
			instance.lens.findingsByLens({
				tests: [{ path: "src/sum.ts", line: 2, severity: "nit", body: "No test covers the empty list." }],
			});
			const verified = instance.verifier.judge(() => "confirmed");

			await review(pr);

			expect(verified).toHaveLength(1);
		});
	});

	it("does not post a Candidate finding that the verifier disproves", async () => {
		instance = await startOn(level("standard"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 10 });
		instance.lens.findingsByLens({
			general: [
				{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1." },
				{ path: "src/sum.ts", line: 3, severity: "important", body: "The loop skips the last value." },
			],
		});
		instance.verifier.judge((c) => (c.line === 3 ? "disproved" : "confirmed"));

		const { review: posted, details } = await review(pr);

		expect(posted.comments).toEqual([{ path: "src/sum.ts", line: 2, body: expect.stringContaining("starts at 1") }]);
		expect(posted.body).not.toContain("skips the last value");
		expect(details).not.toContain("skips the last value");
		expect(severityCounts(details)).toEqual({ important: 1, nit: 0, pre_existing: 0 });
	});

	it("merges the same problem from two Lenses into one Finding", async () => {
		instance = await startOn(level("standard"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 11 });
		instance.lens.findingsByLens({
			general: [{ path: "src/sum.ts", line: 2, severity: "nit", body: "Start the total at 0." }],
			correctness: [{ path: "src/sum.ts", line: 2, severity: "important", body: "sum([]) returns 1, not 0." }],
		});
		const verified = instance.verifier.judge(() => "confirmed");

		const { review: posted, details } = await review(pr);

		expect(verified).toHaveLength(1);
		expect(posted.comments).toHaveLength(1);
		expect(posted.comments[0]!.body).toMatch(/^🔴/);
		expect(severityCounts(details)).toEqual({ important: 1, nit: 0, pre_existing: 0 });
	});

	it("merges one problem that two Lenses report on nearby lines into one Finding", async () => {
		instance = await startOn(level("standard"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 17 });
		instance.lens.findingsByLens({
			general: [{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1." }],
			correctness: [{ path: "src/sum.ts", line: 3, severity: "important", body: "sum([]) returns 1, not 0, because of the start value." }],
		});
		// The verifier of the second report sees the first one as a nearby Candidate finding and names it as the same problem.
		instance.verifier.judge((_candidate, nearby) =>
			nearby[0]?.line === 2 ? { verdict: "confirmed", sameAs: nearby[0].number } : "confirmed",
		);

		const { review: posted, details } = await review(pr);

		expect(posted.comments).toEqual([{ path: "src/sum.ts", line: 2, body: expect.stringContaining("starts at 1") }]);
		expect(details).not.toContain("because of the start value");
		expect(severityCounts(details)).toEqual({ important: 1, nit: 0, pre_existing: 0 });
	});

	it("keeps two problems that two Lenses report on nearby lines as two Findings", async () => {
		instance = await startOn(level("standard"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 18 });
		instance.lens.findingsByLens({
			general: [{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1." }],
			correctness: [{ path: "src/sum.ts", line: 3, severity: "important", body: "The loop skips the last value." }],
		});
		const shown: string[] = [];
		instance.verifier.judge((candidate, nearby) => {
			shown.push(...nearby.map((n) => `${candidate.line}: ${n.line}`));
			return "confirmed";
		});

		const { review: posted, details } = await review(pr);

		expect(shown).toEqual(["3: 2"]);
		expect(posted.comments.map((c) => c.line)).toEqual([2, 3]);
		expect(severityCounts(details)).toEqual({ important: 2, nit: 0, pre_existing: 0 });
	});

	it("marks each inline comment with its Severity, and the verifier can change the Severity", async () => {
		instance = await startOn(level("standard"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 12 });
		instance.lens.findingsByLens({
			general: [
				{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1." },
				{ path: "src/sum.ts", line: 3, severity: "nit", body: "Name the loop variable value." },
				{ path: "src/sum.ts", line: 4, severity: "important", body: "The function already returned 1 for [] before." },
			],
		});
		instance.verifier.judge((c) => (c.line === 4 ? { verdict: "confirmed", severity: "pre_existing" } : "confirmed"));

		const { review: posted } = await review(pr);

		const byLine = new Map(posted.comments.map((c) => [c.line, c.body]));
		expect(byLine.get(2)).toMatch(/^🔴 \*\*Important\*\*/);
		expect(byLine.get(3)).toMatch(/^🟡 \*\*Nit\*\*/);
		expect(byLine.get(4)).toMatch(/^🟣 \*\*Pre-existing\*\*/);
	});

	it("lists Findings by Severity in a neutral Check, with the Severity counts on the last line", async () => {
		instance = await startOn(level("standard"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 13 });
		instance.lens.findingsByLens({
			general: [
				{ path: "src/sum.ts", line: 3, severity: "nit", body: "Name the loop variable value." },
				{ path: "src/sum.ts", line: 4, severity: "pre_existing", body: "Callers never check for NaN." },
				{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1." },
			],
		});

		const { check, details } = await review(pr);

		expect(check).toMatchObject({ name: "Open Ship Review", status: "completed", conclusion: "neutral" });
		const important = details.indexOf("starts at 1");
		const nit = details.indexOf("loop variable");
		const preExisting = details.indexOf("NaN");
		expect(important).toBeGreaterThan(-1);
		expect(important).toBeLessThan(nit);
		expect(nit).toBeLessThan(preExisting);
		expect(details.trimEnd().split("\n").at(-1)).toBe(
			'<!-- open-ship-severity: {"important":1,"nit":1,"pre_existing":1} -->',
		);
	});

	it("ends the Check neutral with zero counts when there are no Findings", async () => {
		instance = await startOn(level("quick"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 14 });

		const { check, details } = await review(pr);

		expect(check.conclusion).toBe("neutral");
		expect(severityCounts(details)).toEqual({ important: 0, nit: 0, pre_existing: 0 });
	});

	it("leaves out the Severity line when no Lens gave a result", async () => {
		instance = await startOn(level("quick"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 15 });
		instance.lens.reply(fauxAssistantMessage("I could not finish the review."));

		await instance.sendPullRequest("opened", pr);
		await instance.reviewCompleted(pr);

		const check = instance.forge.checks("acme/app")[0]!;
		expect(check.conclusion).toBe("neutral");
		expect(check.output?.summary ?? "").not.toContain("open-ship-severity");
	});

	it("puts a Finding with no line that GitHub can comment on into the summary", async () => {
		instance = await startOn(level("standard"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 16 });
		instance.lens.findingsByLens({
			general: [
				{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1." },
				{ path: "src/sum.ts", line: 40, severity: "nit", body: "Line forty is outside every hunk." },
				{ path: "src/other.ts", line: 1, severity: "pre_existing", body: "The other file is not in the diff." },
			],
		});

		const { review: posted, details } = await review(pr);

		expect(posted.comments.map((c) => `${c.path}:${c.line}`)).toEqual(["src/sum.ts:2"]);
		expect(posted.body).toContain("src/sum.ts:40");
		expect(posted.body).toContain("outside every hunk");
		expect(posted.body).toContain("src/other.ts:1");
		expect(posted.body).toContain("not in the diff");
		expect(severityCounts(details)).toEqual({ important: 1, nit: 1, pre_existing: 1 });
	});

	describe("read-only checkout", () => {
		it("lets a Lens read a file outside the diff, with read, grep, find and ls and no shell", async () => {
			instance = await startOn(level("quick"));
			instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
			const pr = instance.forge.addPullRequest({
				repo: "acme/app",
				number: 20,
				files: {
					"src/sum.ts": "export function sum(values: number[]): number {\n\treturn 0;\n}\n",
					"src/limits.ts": "export const MAX_ITEMS = 10;\n",
				},
			});
			// The scripted Lens reports the file it read when it has only the read-only tools, and the tools it got when not.
			instance.lens.reply(
				fauxAssistantMessage([fauxToolCall("read", { path: "src/limits.ts" })], { stopReason: "toolUse" }),
				(context: ScriptedContext) => {
					const tools = toolNames(context).join(", ");
					const read = toolResults(context).find((r) => r.toolName === "read");
					const body =
						tools === "find, grep, ls, read, submit_findings"
							? `sum ignores the limit: ${read?.text.trim()}`
							: `The Lens got other tools: ${tools}`;
					return findingsMessage([{ path: "src/sum.ts", line: 2, body }]);
				},
			);

			const { review: posted } = await review(pr);

			expect(posted.comments[0]!.body).toContain("sum ignores the limit: export const MAX_ITEMS = 10;");
		});

		it("answers grep, find and ls inside the checkout and refuses paths outside it", async () => {
			instance = await startOn(level("quick"));
			instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
			const pr = instance.forge.addPullRequest({
				repo: "acme/app",
				number: 21,
				files: {
					"src/sum.ts": "export function sum(values: number[]): number {\n\treturn 0;\n}\n",
					"src/limits.ts": "export const MAX_ITEMS = 10;\n",
					escape: { symlink: "/etc/hostname" },
				},
			});
			// The scripted Lens checks each tool result and reports what it found wrong, or that every answer was right.
			instance.lens.reply(
				fauxAssistantMessage(
					[
						fauxToolCall("grep", { pattern: "MAX_ITEMS" }),
						fauxToolCall("find", { pattern: "*.ts" }),
						fauxToolCall("ls", { path: "src" }),
						fauxToolCall("read", { path: "/etc/hostname" }),
						fauxToolCall("read", { path: "escape" }),
						fauxToolCall("ls", { path: "../.." }),
					],
					{ stopReason: "toolUse" },
				),
				(context: ScriptedContext) => {
					const [grep, find, ls, readAbsolute, readSymlink, lsParent] = toolResults(context);
					const wrong: string[] = [];
					if (grep?.toolName !== "grep" || grep.isError || !grep.text.includes("src/limits.ts:1:")) wrong.push(`grep: ${grep?.text}`);
					if (find?.toolName !== "find" || find.isError || find.text.split("\n").sort().join(",") !== "src/limits.ts,src/sum.ts") {
						wrong.push(`find: ${find?.text}`);
					}
					if (ls?.toolName !== "ls" || ls.isError || ls.text.split("\n").join(",") !== "limits.ts,sum.ts") wrong.push(`ls: ${ls?.text}`);
					if (readAbsolute?.toolName !== "read" || !readAbsolute.isError) wrong.push(`read /etc/hostname: ${readAbsolute?.text}`);
					if (readSymlink?.toolName !== "read" || !readSymlink.isError) wrong.push(`read escape: ${readSymlink?.text}`);
					if (lsParent?.toolName !== "ls" || !lsParent.isError) wrong.push(`ls ../..: ${lsParent?.text}`);
					const body = wrong.length === 0 ? "Every tool answer was right." : `Wrong tool answers: ${wrong.join(" | ")}`;
					return findingsMessage([{ path: "src/sum.ts", line: 2, body }]);
				},
			);

			const { review: posted } = await review(pr);

			expect(posted.comments[0]!.body).toContain("Every tool answer was right.");
		});
	});

	// The in-memory hosts keep nothing across a restart. test/rivet-restart.test.ts runs this case on the local Rivet host.
	it.skipIf(runtime === "alchemy")("finishes a Review cut off during verification, with one Check and one review", async () => {
		instance = await startOn(level("standard"));
		instance.forge.setRepoConfig("acme/app", { review: { trigger: "once" } });
		const pr = instance.forge.addPullRequest({ repo: "acme/app", number: 30 });
		instance.lens.findingsByLens({
			general: [{ path: "src/sum.ts", line: 2, severity: "important", body: "The total starts at 1." }],
		});
		const verifying = instance.verifier.hang();
		await instance.sendPullRequest("opened", pr);
		await verifying.reached;

		await instance.stop();
		await instance.boot();
		await instance.reviewCompleted(pr);

		expect(instance.forge.checks("acme/app")).toHaveLength(1);
		const reviews = instance.forge.reviews("acme/app", 30);
		expect(reviews).toHaveLength(1);
		expect(reviews[0]!.comments).toMatchObject([{ path: "src/sum.ts", line: 2 }]);
	});
});


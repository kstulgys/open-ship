// Import from 0.3: an Operator who moves an Instance from 0.3 to the Instance program imports the Personal sign-ins and
// the Spend of the current month from the 0.3 data folder. A 0.3 Instance (the old runtime) writes the data folder; the
// import goes into an Instance on the Instance program.
import { rm } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DASHBOARD_ENV, withDashboard } from "./harness/dashboard.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";

const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };
const ENV = { ...DASHBOARD_ENV, ...SIGN_IN_KEY };
const NOVEMBER = new Date("2026-11-20T10:00:00Z");
const DECEMBER = new Date("2026-12-10T10:00:00Z");
/** Prices high enough that one Review costs more than a few cents. */
const HIGH_PRICES = { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 };

/** Personal sign-ins on: the lens role takes `scripted-pro` on a `scripted-sub` sign-in. */
function personalSignIns(c: ConfigObject): void {
	withDashboard(c);
	c.personal_sign_ins = {};
	c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
}

/** `login` comments `@open-ship review` on a new pull request; wait for the Review. */
async function commandReview(open: TestInstance, number: number, login: string): Promise<FakePullRequest> {
	const pr = open.forge.addPullRequest({ repo: "acme/app", number });
	await open.sendComment(pr, "@open-ship review", { author: login });
	await open.reviewCompleted(pr);
	return pr;
}

/** What the 0.3 Instance left: its data folder, the Spend of each month, and its pull requests. */
interface Old {
	readonly folder: string;
	readonly november: number;
	readonly december: number;
	readonly prs: FakePullRequest[];
}

let old: Old;

beforeAll(async () => {
	const open = await TestInstance.start({ runtime: "old", config: personalSignIns, env: ENV });
	try {
		open.forge.addOrgMember("acme", "alice");
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
		open.lens.prices = HIGH_PRICES;
		await open.connectPersonalSignIn("alice", "scripted-sub");
		open.now = NOVEMBER;
		const first = await commandReview(open, 1, "bob");
		open.now = DECEMBER;
		open.lens.replyWithFindings([{ path: "src/sum.ts", line: 2, body: "The total starts at 1." }]);
		const second = await commandReview(open, 2, "bob");
		const third = await commandReview(open, 3, "alice");
		const november = open.spend.total({ month: "2026-11" }).cost ?? 0;
		const december = open.spend.total({ month: "2026-12" }).cost ?? 0;
		await open.stop();
		old = { folder: await open.backupData(), november, december, prs: [first, second, third] };
	} finally {
		await open.close();
	}
}, 120_000);

afterAll(async () => {
	if (old) await rm(old.folder, { recursive: true, force: true });
});

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

/** An Instance on the Instance program, in December 2026, with the Personal sign-ins on. */
async function start(edit: (c: ConfigObject) => void = () => {}, env: Record<string, string> = ENV): Promise<TestInstance> {
	instance = await TestInstance.start({
		runtime: "alchemy",
		config: (c) => {
			personalSignIns(c);
			edit(c);
		},
		env,
	});
	instance.now = DECEMBER;
	instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
	return instance;
}

describe("import-0.3", () => {
	it("lets a Member who connected a Personal sign-in on 0.3 pay for a Run with no new connect", async () => {
		const open = await start();

		const output = await open.importData(old.folder);

		expect(output.code).toBe(0);
		expect(output.stdout).toContain("Personal sign-ins: 1 imported (alice)");
		await commandReview(open, 4, "alice");
		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(open.subscription.modelIds).toEqual(["scripted-pro"]);
		expect(open.lens.calls).toBe(0);
	});

	it("counts the 0.3 Spend of the current month in the Instance Spend, and nothing of earlier months", async () => {
		expect(old.november).toBeGreaterThan(0.1);
		expect(old.december).toBeGreaterThan(0.1);
		const open = await start();

		const output = await open.importData(old.folder);

		expect(output.code).toBe(0);
		expect(output.stdout).toContain(`Spend of December 2026 (UTC): 3 entries imported, $${old.december.toFixed(2)}`);
		expect(output.stdout).toContain("Spend of other months: 1 entry not imported");
		expect(open.spend.total({ month: "2026-12" }).cost).toBeCloseTo(old.december, 6);
		expect(open.spend.total().cost).toBeCloseTo(old.december, 6);
		expect(open.spend.total({ month: "2026-12", payer: "alice" }).totalTokens).toBeGreaterThan(0);
	});

	it.each([
		{ limit: "the Instance Spend limit", config: (c: ConfigObject) => (c.spend_limit = 0.1), repo: {}, says: "the Instance Spend limit for December 2026 is reached" },
		{ limit: "a Repo Spend limit", config: () => {}, repo: { spend_limits: { review: 0.1 } }, says: "the Review Spend limit of this Repo for December 2026 is reached" },
	])("counts the 0.3 Spend of the current month in $limit", async ({ config, repo, says }) => {
		const open = await start(config);
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, ...repo });

		await open.importData(old.folder);
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 5 });
		await open.sendComment(pr, "@open-ship review", { author: "bob" });
		await open.forge.waitFor((f) => f.comments("acme/app", 5).some((c) => c.body.includes("did not start a Review")));

		expect(open.lens.calls).toBe(0);
		const notice = open.forge.comments("acme/app", 5).find((c) => c.body.includes("did not start a Review"));
		expect(notice!.body).toContain(says);
	});

	it("imports nothing on a second run, and says so", async () => {
		const open = await start();
		await open.importData(old.folder);
		const spent = open.spend.total();
		await open.disconnectPersonalSignIn("alice");

		const again = await open.importData(old.folder);

		expect(again.code).toBe(0);
		expect(again.stdout).toContain("Nothing to import: this Instance has each Personal sign-in and each Spend entry of");
		expect(again.stdout).toContain("Personal sign-ins: 1 already on this Instance (alice)");
		expect(again.stdout).toContain("Spend of December 2026 (UTC): 3 entries already on this Instance");
		expect(open.spend.total()).toEqual(spent);
		// The Member disconnected after the first import: the second import does not connect them again.
		await commandReview(open, 6, "alice");
		expect(open.subscription.accessTokens).toEqual([]);
		expect(open.lens.calls).toBe(1);
	});

	it("does not import Run history, Findings records or sleeping Runs, and says so", async () => {
		const open = await start();

		const output = await open.importData(old.folder);

		expect(output.stdout).toContain(
			"Not imported: the history of 3 Runs (0 of them sleeping or waiting for an event), the Findings records and the other Durable records. Open pull requests get a new Review at their next push or Command.",
		);
		expect(await open.recordedFindingsOf(old.prs[1]!)).toEqual([]);
	});

	it("imports nothing when the sign-in key of the Instance cannot open a 0.3 sign-in", async () => {
		const open = await start(() => {}, { ...DASHBOARD_ENV, OPEN_SHIP_SIGN_IN_KEY: "another passphrase of this Instance" });

		const output = await open.importData(old.folder);

		expect(output.code).toBe(1);
		expect(output.stderr).toContain("OPEN_SHIP_SIGN_IN_KEY cannot open the Personal sign-in of alice");
		expect(output.stderr).toContain("Nothing was imported.");
		expect(open.spend.total().cost).toBeNull();
	});

	it("refuses a folder with no 0.3 data", async () => {
		const open = await start();

		const output = await open.importData(open.folder);

		expect(output.code).toBe(1);
		expect(output.stderr).toContain("has no spend.sqlite, no personal-sign-ins folder and no state.sqlite");
	});
});

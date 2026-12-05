// Import from 0.3: an Operator who moves an Instance from 0.3 to the Instance program imports the Personal sign-ins and
// the Spend of the current month from the 0.3 data folder. The test writes the data folder as a 0.3 Instance left it
// (test/harness/data-0-3.ts); the import goes into an Instance on the Instance program.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DASHBOARD_ENV, withDashboard } from "./harness/dashboard.ts";
import { type SpendRow03, writeDataFolder03 } from "./harness/data-0-3.ts";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";
import type { SpendRow } from "../src/spend/spend-book.ts";

const SIGN_IN_KEY = { OPEN_SHIP_SIGN_IN_KEY: "a long random passphrase for tests" };
const ENV = { ...DASHBOARD_ENV, ...SIGN_IN_KEY };
/** The sign-in key of the new Instance, when it is not the key of the 0.3 Instance. */
const NEW_KEY = "the new sign-in key of this Instance";
/** The variable that gives the sign-in key of the 0.3 Instance, when it is not the key of the new Instance. */
const OLD_KEY_ENV = "OPEN_SHIP_0_3_SIGN_IN_KEY";
const NOVEMBER = new Date("2026-11-20T10:00:00Z");
const DECEMBER = new Date("2026-12-10T10:00:00Z");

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

const SUM_SHA = "a".repeat(40);
const run = (number: number) => `acme/app#${number}/review/${SUM_SHA}`;
const row = (number: number, role: string, month: string, cost: number | null, payer: string | null = null): SpendRow03 => ({
	key: `${run(number)}/${role}`,
	provider: payer === null ? "scripted-lens" : "scripted-sub",
	model: "scripted",
	run: run(number),
	agent: "review",
	repo: "acme/app",
	pullRequest: number,
	month,
	tokens: 1200,
	cost,
	payer,
});

/** What the 0.3 Instance left in its data folder: three Reviews, one in November and two in December. */
const NOVEMBER_SPEND = [row(1, "lens/general", "2026-11", 0.5)];
const DECEMBER_SPEND = [row(2, "lens/general", "2026-12", 0.4), row(2, "verifier/1", "2026-12", 0.3), row(3, "lens/general", "2026-12", null, "alice")];
const sum = (rows: readonly SpendRow03[]) => rows.reduce((total, r) => total + (r.cost ?? 0), 0);
/** A 0.3 Spend row as an import of release 0.4.0 wrote it into the Instance aggregate. */
const importedBy040 = (r: SpendRow03): SpendRow => ({
	...r,
	key: `0.3/${r.key}`,
	run: `0.3/${r.run}`,
	input: r.tokens,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: r.tokens,
});

let oldFolder: string;

beforeAll(async () => {
	oldFolder = await mkdtemp(join(tmpdir(), "open-ship-0.3-"));
	await writeDataFolder03(oldFolder, {
		spend: [...NOVEMBER_SPEND, ...DECEMBER_SPEND],
		reviews: [1, 2, 3].map((number) => ({ run: run(number), repo: "acme/app", level: "quick" })),
		signIns: [
			{
				login: "alice",
				provider: "scripted-sub",
				credential: { type: "oauth", access: "access-alice", refresh: "refresh-alice", expires: Date.now() + 365 * 24 * 3_600_000 },
				connectedAt: NOVEMBER.getTime(),
			},
		],
		signInKey: SIGN_IN_KEY.OPEN_SHIP_SIGN_IN_KEY,
		runs: { ended: 3, sleeping: 0 },
	});
});

afterAll(async () => {
	if (oldFolder) await rm(oldFolder, { recursive: true, force: true });
});

let instance: TestInstance | undefined;

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

/** An Instance on the Instance program, in December 2026, with the Personal sign-ins on. */
async function start(edit: (c: ConfigObject) => void = () => {}, env: Record<string, string> = ENV): Promise<TestInstance> {
	instance = await TestInstance.start({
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

		const output = await open.importData(oldFolder);

		expect(output.code).toBe(0);
		expect(output.stdout).toContain("Personal sign-ins: 1 imported (alice)");
		await commandReview(open, 4, "alice");
		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(open.subscription.modelIds).toEqual(["scripted-pro"]);
		expect(open.lens.calls).toBe(0);
	});

	it("counts the 0.3 Spend of the current month in the Instance Spend, and nothing of earlier months", async () => {
		const open = await start();

		const output = await open.importData(oldFolder);

		expect(output.code).toBe(0);
		expect(output.stdout).toContain(`Spend of December 2026 (UTC): 3 entries imported, $${sum(DECEMBER_SPEND).toFixed(2)}`);
		expect(output.stdout).toContain("Spend of other months: 1 entry not imported");
		expect(open.spend.total({ month: "2026-12" }).cost).toBeCloseTo(sum(DECEMBER_SPEND), 6);
		expect(open.spend.total().cost).toBeCloseTo(sum(DECEMBER_SPEND), 6);
		expect(open.spend.total({ month: "2026-12", payer: "alice" }).totalTokens).toBeGreaterThan(0);
	});

	it.each([
		{ limit: "the Instance Spend limit", config: (c: ConfigObject) => (c.spend_limit = 0.1), repo: {}, says: "the Instance Spend limit for December 2026 is reached" },
		{ limit: "a Repo Spend limit", config: () => {}, repo: { spend_limits: { review: 0.1 } }, says: "the Review Spend limit of this Repo for December 2026 is reached" },
	])("counts the 0.3 Spend of the current month in $limit", async ({ config, repo, says }) => {
		const open = await start(config);
		open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" }, ...repo });

		await open.importData(oldFolder);
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 5 });
		await open.sendComment(pr, "@open-ship review", { author: "bob" });
		await open.forge.waitFor((f) => f.comments("acme/app", 5).some((c) => c.body.includes("did not start a Review")));

		expect(open.lens.calls).toBe(0);
		const notice = open.forge.comments("acme/app", 5).find((c) => c.body.includes("did not start a Review"));
		expect(notice!.body).toContain(says);
	});

	it("imports nothing on a second run, and says so", async () => {
		const open = await start();
		await open.importData(oldFolder);
		const spent = open.spend.total();
		await open.disconnectPersonalSignIn("alice");

		const again = await open.importData(oldFolder);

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

	it("stores nothing twice after an import of release 0.4.0 in the same month", async () => {
		const open = await start();
		await open.seedSpend({
			instance: { spend: DECEMBER_SPEND.map(importedBy040), reviews: [2, 3].map((number) => ({ run: `0.3/${run(number)}`, repo: "acme/app", level: "quick" })) },
		});
		await open.importData(oldFolder);
		const spent = open.spend.total();

		const again = await open.importData(oldFolder);

		expect(again.stdout).toContain("Spend of December 2026 (UTC): 3 entries already on this Instance");
		expect(open.spend.total()).toEqual(spent);
		expect(open.spend.total().cost).toBeCloseTo(sum(DECEMBER_SPEND), 6);
		const month = (await open.spendMonthState("2026-12")) as { spend: Record<string, unknown>; reviews: unknown[] } | undefined;
		expect(Object.keys(month?.spend ?? {})).toEqual([]);
		expect(month?.reviews ?? []).toEqual([]);
	});

	it("does not import Run history, Findings records or sleeping Runs, and says so", async () => {
		const open = await start();

		const output = await open.importData(oldFolder);

		expect(output.stdout).toContain(
			"Not imported: the history of 3 Runs (0 of them sleeping or waiting for an event), the Findings records and the other Durable records. Open pull requests get a new Review at their next push or Command.",
		);
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 2 });
		expect(await open.recordedFindingsOf(pr)).toEqual([]);
	});

	it("imports nothing when the sign-in key of the Instance cannot open a 0.3 sign-in", async () => {
		const open = await start(() => {}, { ...DASHBOARD_ENV, OPEN_SHIP_SIGN_IN_KEY: "another passphrase of this Instance" });

		const output = await open.importData(oldFolder);

		expect(output.code).toBe(1);
		expect(output.stderr).toContain("OPEN_SHIP_SIGN_IN_KEY cannot open the Personal sign-in of alice");
		// The sign-in key of the Instance stays: the Operator gives the key of the 0.3 Instance in its own variable.
		expect(output.stderr).toContain(`set ${OLD_KEY_ENV} to the sign-in key of the 0.3 Instance`);
		expect(output.stderr).not.toContain("Set OPEN_SHIP_SIGN_IN_KEY to the sign-in key of the 0.3 Instance");
		expect(output.stderr).toContain("Nothing was imported.");
		expect(open.spend.total().cost).toBeNull();
	});

	it("lets a Model role use the Subscription sign-in that login stored on 0.3, with no new login, and imports it once", async () => {
		const folder = await mkdtemp(join(tmpdir(), "open-ship-0.3-login-"));
		try {
			await writeDataFolder03(folder, {
				subscriptionSignIns: { "scripted-sub": { type: "oauth", access: "access-login-0.3", refresh: "refresh-login-0.3", expires: Date.now() + 3_600_000 } },
				signInKey: SIGN_IN_KEY.OPEN_SHIP_SIGN_IN_KEY,
			});
			const open = await TestInstance.start({
				config: (c) => {
					c.credentials.sub = { type: "subscription", provider: "scripted-sub" };
					c.model_roles.lens = { provider: "scripted-sub", model: "scripted", credential: "sub" };
				},
				env: SIGN_IN_KEY,
			});
			instance = open;
			open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });

			const output = await open.importData(folder);
			const again = await open.importData(folder);

			expect(output.code).toBe(0);
			expect(output.stdout).toContain("Subscription sign-ins: imported (scripted-sub).");
			expect(again.stdout).toContain("Subscription sign-ins: already on this Instance; the import keeps them.");
			expect(again.stdout).toContain("Nothing to import");
			open.subscription.replyWithFindings([]);
			await commandReview(open, 8, "bob");
			expect(open.subscription.accessTokens).toEqual(["access-login-0.3"]);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("seals each 0.3 sign-in again with the sign-in key of the Instance when the 0.3 Instance had another key", async () => {
		const open = await start(() => {}, { ...DASHBOARD_ENV, OPEN_SHIP_SIGN_IN_KEY: NEW_KEY });

		const output = await open.importData(oldFolder, { [OLD_KEY_ENV]: SIGN_IN_KEY.OPEN_SHIP_SIGN_IN_KEY });

		expect(output.code).toBe(0);
		expect(output.stdout).toContain("Personal sign-ins: 1 imported (alice)");
		expect(output.stdout + output.stderr).not.toContain(SIGN_IN_KEY.OPEN_SHIP_SIGN_IN_KEY);
		expect(output.stdout + output.stderr).not.toContain(NEW_KEY);
		await commandReview(open, 4, "alice");
		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
	});

	it("seals the Subscription sign-ins of 0.3 again with the sign-in key of the Instance", async () => {
		const folder = await mkdtemp(join(tmpdir(), "open-ship-0.3-login-"));
		try {
			await writeDataFolder03(folder, {
				subscriptionSignIns: { "scripted-sub": { type: "oauth", access: "access-login-0.3", refresh: "refresh-login-0.3", expires: Date.now() + 3_600_000 } },
				signInKey: SIGN_IN_KEY.OPEN_SHIP_SIGN_IN_KEY,
			});
			const open = await TestInstance.start({
				config: (c) => {
					c.credentials.sub = { type: "subscription", provider: "scripted-sub" };
					c.model_roles.lens = { provider: "scripted-sub", model: "scripted", credential: "sub" };
				},
				env: { OPEN_SHIP_SIGN_IN_KEY: NEW_KEY },
			});
			instance = open;
			open.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });

			const output = await open.importData(folder, { [OLD_KEY_ENV]: SIGN_IN_KEY.OPEN_SHIP_SIGN_IN_KEY });

			expect(output.stdout).toContain("Subscription sign-ins: imported (scripted-sub).");
			open.subscription.replyWithFindings([]);
			await commandReview(open, 8, "bob");
			expect(open.subscription.accessTokens).toEqual(["access-login-0.3"]);
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("names the variable of the 0.3 sign-in key when that key cannot open a 0.3 sign-in", async () => {
		const open = await start(() => {}, { ...DASHBOARD_ENV, OPEN_SHIP_SIGN_IN_KEY: NEW_KEY });

		const output = await open.importData(oldFolder, { [OLD_KEY_ENV]: "a wrong passphrase" });

		expect(output.code).toBe(1);
		expect(output.stderr).toContain(`The sign-in key in ${OLD_KEY_ENV} cannot open the Personal sign-in of alice`);
		expect(open.spend.total().cost).toBeNull();
	});

	it("names only the variable of the Instance sign-in key when that variable is not set", async () => {
		const folder = await mkdtemp(join(tmpdir(), "open-ship-0.3-login-"));
		try {
			await writeDataFolder03(folder, {
				subscriptionSignIns: { "scripted-sub": { type: "oauth", access: "access-login-0.3", refresh: "refresh-login-0.3", expires: Date.now() + 3_600_000 } },
				signInKey: SIGN_IN_KEY.OPEN_SHIP_SIGN_IN_KEY,
			});
			const open = await TestInstance.start({ env: {} });
			instance = open;

			const output = await open.importData(folder);

			expect(output.code).toBe(1);
			expect(output.stderr).toContain("The environment variable OPEN_SHIP_SIGN_IN_KEY is not set. Set it to the sign-in key of this Instance");
			expect(output.stderr).not.toContain("Set it to the sign-in key of the 0.3 Instance");
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	it("refuses a folder with no 0.3 data", async () => {
		const open = await start();

		const output = await open.importData(open.folder);

		expect(output.code).toBe(1);
		expect(output.stderr).toContain("has no spend.sqlite, no personal-sign-ins folder, no sign-ins.enc and no state.sqlite");
	});
});

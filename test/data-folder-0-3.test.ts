// Upgrade from 0.3: an Operator deploys 0.5.0 on the data folder of a 0.3.14 Instance, as it is. The test writes that
// folder as 0.3.14 left it: the Spend ledger `spend.sqlite` with the tables and columns of 0.3.14, and one sealed
// Personal sign-in under `personal-sign-ins/`. The code that seals a sign-in has not changed since `v0.3.14`. The
// Instance boots on the folder, and the dashboard shows the same sign-in and the same Spend.
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { PersonalSignInFiles } from "../src/models/personal-sign-ins.ts";
import { DASHBOARD_ENV, type MySignIn, signIn, withDashboard } from "./harness/dashboard.ts";
import { type ConfigObject, TestInstance } from "./harness/test-instance.ts";

const SIGN_IN_KEY = "a long random passphrase for tests";
const ENV = { ...DASHBOARD_ENV, OPEN_SHIP_SIGN_IN_KEY: SIGN_IN_KEY };
const CONNECTED = new Date("2026-11-20T10:00:00Z");
const DECEMBER = new Date("2026-12-10T10:00:00Z");
const SHA = "a".repeat(40);

/** One row of the 0.3.14 Spend ledger: key, provider, model, Run, Agent, Repo, pull request, month, tokens, cost, Payer. */
type Row = [string, string, string, string, string, string, number, string, number, number | null, string | null];
const run = (pr: number) => `acme/app#${pr}/review/${SHA}`;
const ROWS: Row[] = [
	[`${run(1)}/lens/general`, "scripted-lens", "scripted", run(1), "review", "acme/app", 1, "2026-11", 1200, 0.5, null],
	[`${run(2)}/lens/general`, "scripted-lens", "scripted", run(2), "review", "acme/app", 2, "2026-12", 1200, 0.4, null],
	[`${run(2)}/verifier/1`, "scripted-lens", "scripted", run(2), "review", "acme/app", 2, "2026-12", 1200, 0.3, null],
	[`${run(3)}/lens/general`, "scripted-sub", "scripted-pro", run(3), "review", "acme/app", 3, "2026-12", 1500, null, "alice"],
];

/** Write the data folder of a 0.3.14 Instance at `folder`. */
async function writeDataFolder(folder: string): Promise<void> {
	await mkdir(folder, { recursive: true });
	const db = new Database(join(folder, "spend.sqlite"));
	try {
		db.run(`CREATE TABLE spend (
			key TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, run TEXT NOT NULL, agent TEXT NOT NULL,
			repo TEXT NOT NULL, pull_request INTEGER, month TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
			cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, total_tokens INTEGER NOT NULL, cost REAL,
			PRIMARY KEY (key, provider, model)
		)`);
		db.run("CREATE TABLE reviews (run TEXT PRIMARY KEY, repo TEXT NOT NULL, level TEXT NOT NULL)");
		db.run("ALTER TABLE spend ADD COLUMN payer TEXT");
		for (const [key, provider, model, r, agent, repo, pr, month, tokens, cost, payer] of ROWS) {
			db.run("INSERT INTO spend VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)", [key, provider, model, r, agent, repo, pr, month, tokens, tokens, cost, payer]);
		}
		for (const pr of [1, 2, 3]) db.run("INSERT INTO reviews VALUES (?, ?, ?)", [run(pr), "acme/app", "quick"]);
	} finally {
		db.close();
	}
	const files = new PersonalSignInFiles(join(folder, "personal-sign-ins"), SIGN_IN_KEY);
	const credential = { type: "oauth", access: "access-alice", refresh: "refresh-alice", expires: Date.now() + 365 * 24 * 3_600_000 } as const;
	await files.connectStore("alice", () => CONNECTED.getTime()).modify("scripted-sub", async () => credential);
}

/** Personal sign-ins on: the lens role takes `scripted-pro` on a `scripted-sub` sign-in. */
function personalSignIns(c: ConfigObject): void {
	withDashboard(c);
	c.personal_sign_ins = {};
	c.model_roles.lens.personal = { "scripted-sub": "scripted-pro" };
}

let folder: string;
let instance: TestInstance | undefined;

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "open-ship-0.3.14-"));
	await writeDataFolder(folder);
});

afterAll(async () => {
	if (folder) await rm(folder, { recursive: true, force: true });
});

afterEach(async () => {
	await instance?.close();
	instance = undefined;
});

async function boot(): Promise<TestInstance> {
	instance = await TestInstance.start({ config: personalSignIns, env: ENV, restoreData: folder });
	instance.now = DECEMBER;
	instance.forge.addOrgMember("acme", "alice");
	instance.forge.setRepoConfig("acme/app", { review: { trigger: "manual" } });
	return instance;
}

describe("A data folder of 0.3.14", () => {
	it("boots, and the dashboard shows the Personal sign-in that the Member connected on 0.3.14", async () => {
		const open = await boot();
		const { browser } = await signIn(open, "alice");

		const page = await browser.json<MySignIn>("/me/sign-in");

		expect(page.signIn).toEqual({ provider: "scripted-sub", connectedAt: CONNECTED.toISOString(), state: "working" });
	});

	it("boots, and the Spend page shows the Spend of the month and of the month before, with the Member's own tokens", async () => {
		const open = await boot();
		const { browser } = await signIn(open, "alice");

		const december = await browser.json("/spend");
		const november = await browser.json("/spend?month=2026-11");

		expect(december.month).toBe("2026-12");
		expect(december.total.cost).toBeCloseTo(0.7, 10);
		expect(december.total.totalTokens).toBe(3900);
		expect(december.agents.review.cost).toBeCloseTo(0.7, 10);
		expect(december.repos.map((r: { repo: string }) => r.repo)).toEqual(["acme/app"]);
		expect(december.mine.total).toMatchObject({ totalTokens: 1500, cost: null });
		expect(november.total.cost).toBeCloseTo(0.5, 10);
		expect((await browser.page("/spend")).body).toContain('id="total">$0.70<');
	});

	it("lets the Member pay for a Review with the Personal sign-in of 0.3.14, with no new connect", async () => {
		const open = await boot();
		const pr = open.forge.addPullRequest({ repo: "acme/app", number: 4 });

		await open.sendComment(pr, "@open-ship review", { author: "alice" });
		await open.reviewCompleted(pr);

		expect(open.subscription.accessTokens).toEqual(["access-alice"]);
		expect(open.subscription.modelIds).toEqual(["scripted-pro"]);
		expect(open.lens.calls).toBe(0);
	});
});

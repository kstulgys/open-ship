// A data folder as a 0.3 Instance left it, for the tests of `import-0.3`: the Spend ledger `spend.sqlite`, the sealed
// Personal sign-ins under `personal-sign-ins/`, the sealed Subscription sign-ins in `sign-ins.enc`, and the Runs of the
// Durable runtime in `state.sqlite`. The tables have the columns that 0.3 wrote, so the import reads the folder as it
// reads a real one.
import { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { PersonalSignInFiles } from "../../src/models/personal-sign-ins.ts";
import { SignInStore } from "../../src/models/sign-in-store.ts";

/** One row of the 0.3 Spend ledger. `payer`: the login of the Member whose Personal sign-in paid; `null`: the Instance. */
export interface SpendRow03 {
	readonly key: string;
	readonly provider: string;
	readonly model: string;
	readonly run: string;
	readonly agent: "review" | "steward" | "approvals";
	readonly repo: string;
	readonly pullRequest: number | null;
	readonly month: string;
	readonly tokens: number;
	readonly cost: number | null;
	readonly payer: string | null;
}

/** A Personal sign-in that a Member connected on 0.3. */
export interface SignIn03 {
	readonly login: string;
	readonly provider: string;
	readonly credential: Credential;
	readonly connectedAt: number;
}

export interface DataFolder03 {
	readonly spend?: readonly SpendRow03[];
	/** The completed Reviews: their Run, Repo and Review level. */
	readonly reviews?: readonly { readonly run: string; readonly repo: string; readonly level: string }[];
	readonly signIns?: readonly SignIn03[];
	/** The sign-in key of the 0.3 Instance, which sealed each sign-in. */
	readonly signInKey?: string;
	/** The Runs of the Durable runtime: how many ended, and how many sleep or wait for an event. */
	readonly runs?: { readonly ended: number; readonly sleeping: number };
	/** A ledger from before Personal sign-ins has no `payer` column. */
	readonly withoutPayer?: boolean;
	/** The Subscription sign-ins that `open-ship login` stored on 0.3, by provider ID, in `sign-ins.enc`. */
	readonly subscriptionSignIns?: Readonly<Record<string, Credential>>;
}

/** Write a 0.3 data folder at `folder`. */
export async function writeDataFolder03(folder: string, data: DataFolder03): Promise<void> {
	await mkdir(folder, { recursive: true });
	if (data.spend !== undefined || data.reviews !== undefined) {
		const db = new Database(join(folder, "spend.sqlite"));
		try {
			db.run(`CREATE TABLE spend (
				key TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, run TEXT NOT NULL, agent TEXT NOT NULL,
				repo TEXT NOT NULL, pull_request INTEGER, month TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
				cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, total_tokens INTEGER NOT NULL, cost REAL,
				PRIMARY KEY (key, provider, model)
			)`);
			db.run("CREATE TABLE reviews (run TEXT PRIMARY KEY, repo TEXT NOT NULL, level TEXT NOT NULL)");
			if (!data.withoutPayer) db.run("ALTER TABLE spend ADD COLUMN payer TEXT");
			for (const row of data.spend ?? []) {
				const values = [row.key, row.provider, row.model, row.run, row.agent, row.repo, row.pullRequest, row.month, row.tokens, 0, 0, 0, row.tokens, row.cost];
				if (data.withoutPayer) {
					db.run("INSERT INTO spend VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", values);
				} else {
					db.run("INSERT INTO spend VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [...values, row.payer]);
				}
			}
			for (const review of data.reviews ?? []) db.run("INSERT INTO reviews VALUES (?, ?, ?)", [review.run, review.repo, review.level]);
		} finally {
			db.close();
		}
	}
	if (data.signIns !== undefined) {
		if (data.signInKey === undefined) throw new Error("A 0.3 data folder with sign-ins needs the sign-in key that sealed them");
		const files = new PersonalSignInFiles(join(folder, "personal-sign-ins"), data.signInKey);
		for (const signIn of data.signIns) {
			await files.connectStore(signIn.login, () => signIn.connectedAt).modify(signIn.provider, async () => signIn.credential);
		}
	}
	if (data.subscriptionSignIns !== undefined) {
		if (data.signInKey === undefined) throw new Error("A 0.3 data folder with sign-ins needs the sign-in key that sealed them");
		const store = await SignInStore.open(join(folder, "sign-ins.enc"), data.signInKey);
		for (const [provider, credential] of Object.entries(data.subscriptionSignIns)) await store.modify(provider, async () => credential);
	}
	if (data.runs !== undefined) {
		const db = new Database(join(folder, "state.sqlite"));
		try {
			// pi-durable keeps a task's kind as a JSON string; an ended task is `terminal`.
			db.run("CREATE TABLE tasks (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL)");
			for (let i = 0; i < data.runs.ended; i++) db.run("INSERT INTO tasks (kind, status) VALUES (?, ?)", ['"openship.review"', "terminal"]);
			for (let i = 0; i < data.runs.sleeping; i++) db.run("INSERT INTO tasks (kind, status) VALUES (?, ?)", ['"openship.steward"', "sleeping"]);
		} finally {
			db.close();
		}
	}
}

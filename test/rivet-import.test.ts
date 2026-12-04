// `open-ship import-0.3` on a local Rivet host: the command reaches the Instance aggregate through the gateway of the
// engine, and a second run of the command finds what the first one wrote. The test starts the Rivet engine (the
// rivet-engine binary of @rivetkit/engine-cli, with its data in a temporary folder, on free ports) and a node of its pool,
// and runs the command as an Operator does.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getEnginePath } from "@rivetkit/engine-cli";
import { afterAll, beforeAll, expect, it } from "vitest";
import { stringify } from "yaml";
import { PersonalSignInFiles } from "../src/models/personal-sign-ins.ts";
import { monthOf, SpendLedger } from "../src/spend/spend.ts";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";

const TOKEN = "rivet-test-token";
const SIGN_IN_KEY = "a long random passphrase for tests";
const ROOT = join(import.meta.dirname, "..");

let folder: string;
let engine: ChildProcess | undefined;
let node: ChildProcess | undefined;
let plane: FakeControlPlane;
let env: Record<string, string | undefined>;
let configPath: string;
let endpoint: string;
let printed = "";

/** A port that nothing listens on now. */
function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

async function until(check: () => Promise<boolean> | boolean, ms: number, what: string): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await Promise.resolve().then(check).catch(() => false)) return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`Timed out: ${what}. The node printed:\n${printed.slice(-6000)}`);
}

const rivet = (path: string, init?: RequestInit) =>
	fetch(endpoint + path, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });

/** Run `open-ship import-0.3 <folder>` against the Instance on the engine; resolve with its exit code and output. */
function importData(from: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return openShip("import-0.3", from);
}

/** Run an `open-ship` command against the Instance on the engine; resolve with its exit code and output. */
function openShip(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const command = spawn("bun", ["src/cli.ts", ...args, "--config", configPath], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	command.stdout!.on("data", (data) => (stdout += String(data)));
	command.stderr!.on("data", (data) => (stderr += String(data)));
	return new Promise((resolve) => command.on("exit", (code) => resolve({ code, stdout, stderr })));
}

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "open-ship-rivet-import-"));
	plane = await FakeControlPlane.start();
	const [guard, peer, metrics] = [await freePort(), await freePort(), await freePort()];
	endpoint = `http://127.0.0.1:${guard}`;
	configPath = join(folder, "open-ship.yml");
	await writeFile(
		configPath,
		stringify({
			data_dir: join(folder, "data"),
			github: { token_broker: { url: plane.url, token_env: "OPEN_SHIP_BROKER_TOKEN" }, webhook_secret_env: "GITHUB_WEBHOOK_SECRET" },
			credentials: { local: { type: "api_key", env: "LOCAL_MODEL_KEY" } },
			providers: { local: { base_url: "http://127.0.0.1:9", api: "openai-completions" } },
			model_roles: {
				lens: { provider: "local", model: "scripted", credential: "local" },
				verifier: { provider: "local", model: "scripted", credential: "local" },
			},
			repos: ["acme/app"],
			sandbox: { backend: "local", allow_unsafe_local: true },
			dashboard: { organization: "acme", client_id: "Iv1.dashboard", client_secret_env: "DASHBOARD_CLIENT_SECRET" },
			personal_sign_ins: {},
		}),
	);
	env = {
		...process.env,
		OPEN_SHIP_TEST_CONFIG: configPath,
		OPEN_SHIP_BROKER_TOKEN: plane.instanceToken,
		GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
		LOCAL_MODEL_KEY: "local-key",
		OPEN_SHIP_SIGN_IN_KEY: SIGN_IN_KEY,
		DASHBOARD_CLIENT_SECRET: "dashboard-test-secret",
		ALCHEMY_STACK_NAME: "open-ship",
		ALCHEMY_STAGE: "test",
		RIVET_ENDPOINT: endpoint,
		RIVET_TOKEN: TOKEN,
		RIVET_NAMESPACE: "open-ship",
		RIVET_POOL: "default",
	};
	const data = join(folder, "rivet");
	engine = spawn(getEnginePath(), [], {
		env: {
			...process.env,
			RIVET__AUTH__ADMIN_TOKEN: TOKEN,
			RIVET__GUARD__PORT: String(guard),
			RIVET__API_PEER__PORT: String(peer),
			RIVET__METRICS__PORT: String(metrics),
			RIVET__STORAGE__LOG_DIRECTORY: data,
			RIVET__STORAGE__AUTO_PROVISION_PARTITIONS: "true",
			RIVET__OBJECT_STORAGE__PRIMARY__FILE_SYSTEM__PATH: join(data, "objects"),
			RIVET__TELEMETRY__ENABLED: "false",
		},
		stdio: "ignore",
	});
	await until(async () => (await fetch(`${endpoint}/health`)).ok, 30_000, "the Rivet engine");
	await until(async () => (await rivet("/namespaces", { method: "POST", body: JSON.stringify({ name: "open-ship" }) })).ok, 30_000, "the namespace");
	await rivet("/pools/default?namespace=open-ship", { method: "PUT", body: "{}" });
	node = spawn("bun", ["test/harness/rivet-node.ts"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
	node.stdout!.on("data", (data) => (printed += String(data)));
	node.stderr!.on("data", (data) => (printed += String(data)));
	await until(() => /connected|runner.*started|Rivet node/i.test(printed), 60_000, "the node");
}, 120_000);

afterAll(async () => {
	node?.kill("SIGKILL");
	engine?.kill("SIGKILL");
	await plane?.stop();
	if (folder) await rm(folder, { recursive: true, force: true });
});

it("imports the Spend of the current month into the Instance on Rivet, and nothing on a second run", async () => {
	const old = join(folder, "data-0.3");
	const ledger = SpendLedger.open(old);
	const tokens = { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200 };
	ledger.record({ key: "acme/app#1/review/head1/lens/general", runName: "acme/app#1/review/head1", account: { agent: "review", repo: "acme/app", pullRequest: 1 }, provider: "anthropic", model: "claude", tokens, cost: 0.25, payer: null });
	ledger.close();
	const month = new Date(`${monthOf(new Date())}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

	const first = await importData(old);
	const second = await importData(old);

	expect(first.stdout).toContain(`Spend of ${month} (UTC): 1 entry imported, $0.25.`);
	expect(first.code).toBe(0);
	expect(second.stdout).toContain("Nothing to import");
	expect(second.stdout).toContain(`Spend of ${month} (UTC): 0 entries imported, $0.00.`);
	expect(second.stdout).toContain(`Spend of ${month} (UTC): 1 entry already on this Instance, $0.25.`);
	expect(second.code).toBe(0);
}, 120_000);

it("lists and removes the Personal sign-ins of the Instance on Rivet, and reads no file of the data folder", async () => {
	const old = join(folder, "data-0.3-sign-ins");
	const connectedAt = Date.parse("2026-12-01T10:00:00Z");
	await new PersonalSignInFiles(join(old, "personal-sign-ins"), SIGN_IN_KEY)
		.connectStore("carol", () => connectedAt)
		.modify("scripted-sub", async () => ({ type: "api_key", key: "test-access" }));
	expect((await importData(old)).stdout).toContain("Personal sign-ins: 1 imported (carol)");

	const listed = await openShip("personal-sign-ins", "list");
	const removed = await openShip("personal-sign-ins", "remove", "carol");
	const after = await openShip("personal-sign-ins", "list");

	expect(listed.code).toBe(0);
	expect(listed.stdout).toMatch(/^carol\s+scripted-sub\s+2026-12-01T10:00:00.000Z\s+working$/m);
	expect(removed).toMatchObject({ code: 0, stdout: "Removed the Personal sign-in of carol.\n" });
	expect(after).toMatchObject({ code: 0, stdout: "No Member has a Personal sign-in.\n" });
	expect(existsSync(join(folder, "data", "personal-sign-ins"))).toBe(false);
}, 120_000);

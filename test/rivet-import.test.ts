// The Operator commands and `open-ship serve` on a local Rivet host: they reach the Instance aggregate through the
// gateway of the engine, and a second run of `import-0.3` finds what the first one wrote. The test starts the Rivet
// engine (see harness/rivet-engine.ts) and a node of its pool, and runs each command as an Operator does. The Instance
// config turns on the dashboard and Personal sign-ins.
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { stringify } from "yaml";
import { PersonalSignInFiles } from "../src/models/personal-sign-ins.ts";
import { monthOf } from "../src/spend/spend.ts";
import { writeDataFolder03 } from "./harness/data-0-3.ts";
import { FakeControlPlane } from "./harness/fake-control-plane.ts";
import { RivetEngine } from "./harness/rivet-engine.ts";

const SIGN_IN_KEY = "a long random passphrase for tests";
const ROOT = join(import.meta.dirname, "..");

let folder: string;
let engine: RivetEngine | undefined;
let node: ChildProcess | undefined;
let plane: FakeControlPlane;
let env: Record<string, string | undefined>;
let configPath: string;

/** Run `open-ship import-0.3 <folder>` against the Instance on the engine; resolve with its exit code and output. */
function importData(from: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return openShip("import-0.3", from);
}

/** Run an `open-ship` command against the Instance on the engine; resolve with its exit code and output. */
function openShip(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return openShipWith(env, [...args, "--config", configPath]);
}

/** Run `open-ship` with `args` and the environment `commandEnv`; resolve with its exit code and output. */
function openShipWith(commandEnv: Record<string, string | undefined>, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const command = spawn("bun", ["src/cli.ts", ...args], { cwd: ROOT, env: commandEnv, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	command.stdout!.on("data", (data) => (stdout += String(data)));
	command.stderr!.on("data", (data) => (stderr += String(data)));
	return new Promise((resolve) => command.on("exit", (code) => resolve({ code, stdout, stderr })));
}

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "open-ship-rivet-import-"));
	plane = await FakeControlPlane.start();
	configPath = join(folder, "open-ship.yml");
	await writeFile(
		configPath,
		stringify({
			data_dir: join(folder, "data"),
			server: { host: "127.0.0.1", port: 0 },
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
	engine = await RivetEngine.start(folder);
	env = {
		...process.env,
		...engine.env,
		OPEN_SHIP_CONFIG: configPath,
		OPEN_SHIP_BROKER_TOKEN: plane.instanceToken,
		GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
		LOCAL_MODEL_KEY: "local-key",
		OPEN_SHIP_SIGN_IN_KEY: SIGN_IN_KEY,
		DASHBOARD_CLIENT_SECRET: "dashboard-test-secret",
	};
	node = await engine.startNode(env);
}, 120_000);

afterAll(async () => {
	await engine?.stop();
	await plane?.stop();
	if (folder) await rm(folder, { recursive: true, force: true });
});

it("serves an Instance with the dashboard and Personal sign-ins on Rivet", async () => {
	const served = await engine!.spawn(["src/cli.ts", "serve"], env, /listening on (\S+)/);
	const url = served.match[1]!;

	const health = await fetch(new URL("/healthz", url));
	const page = await fetch(new URL("/me/sign-in", url), { redirect: "manual" });
	const login = await fetch(new URL("/auth/login", url), { redirect: "manual" });

	expect(health.status).toBe(200);
	// A person who is not signed in goes to GitHub sign-in.
	expect(page.headers.get("location")).toContain("/auth/login");
	expect(login.headers.get("location")).toContain("github.com/login/oauth/authorize");
	expect(existsSync(join(folder, "data", "dashboard", "session-key"))).toBe(false);
}, 120_000);

it("runs open-ship login on the Instance on Rivet, and writes no file to the data folder", async () => {
	// No answer comes on the input, so the sign-in flow stops at its first question.
	const run = await openShip("login", "anthropic");

	expect(run.stdout).toMatch(/1\) /);
	expect(run.stderr, run.stderr).toContain("Login stopped: the input ended before an answer.");
	expect(existsSync(join(folder, "data", "device-id"))).toBe(false);
	expect(existsSync(join(folder, "data", "sign-ins.enc"))).toBe(false);
}, 120_000);

it("imports the Spend of the current month into the Instance on Rivet, and nothing on a second run", async () => {
	const old = join(folder, "data-0.3");
	const run = "acme/app#1/review/head1";
	await writeDataFolder03(old, {
		spend: [{ key: `${run}/lens/general`, run, agent: "review", repo: "acme/app", pullRequest: 1, provider: "anthropic", model: "claude", month: monthOf(new Date()), tokens: 1200, cost: 0.25, payer: null }],
	});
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

it("imports into one Instance of a shared Instance stack with --instance, seals the sign-ins with its key, and imports nothing on a second run", async () => {
	const old = join(folder, "data-0.3-hosted");
	const run = "acme/app#2/review/head2";
	const connectedAt = Date.parse("2026-12-02T10:00:00Z");
	await writeDataFolder03(old, {
		spend: [{ key: `${run}/lens/general`, run, agent: "review", repo: "acme/app", pullRequest: 2, provider: "anthropic", model: "claude", month: monthOf(new Date()), tokens: 900, cost: 0.75, payer: null }],
		signIns: [{ login: "dave", provider: "scripted-sub", credential: { type: "api_key", key: "dave-access" }, connectedAt }],
		signInKey: SIGN_IN_KEY,
	});
	// A shared Instance stack gives each Instance its own sign-in key. The command reads no Instance config.
	const hosted = { ...env, OPEN_SHIP_CONFIG: undefined, OPEN_SHIP_SIGN_IN_KEY: "the sign-in key of the Instance acme-hosted", OPEN_SHIP_0_3_SIGN_IN_KEY: SIGN_IN_KEY };
	const month = new Date(`${monthOf(new Date())}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

	const first = await openShipWith(hosted, ["import-0.3", old, "--instance", "acme-hosted"]);
	const second = await openShipWith(hosted, ["import-0.3", old, "--instance", "acme-hosted"]);
	const selfHosted = await openShip("personal-sign-ins", "list");

	expect(first.stderr).toBe("");
	expect(first.code).toBe(0);
	expect(first.stdout).toContain(`Imported from ${old} into the Instance acme-hosted:`);
	expect(first.stdout).toContain("Personal sign-ins: 1 imported (dave).");
	expect(first.stdout).toContain(`Spend of ${month} (UTC): 1 entry imported, $0.75.`);
	expect(second.code).toBe(0);
	expect(second.stdout).toContain("Nothing to import");
	expect(second.stdout).toContain("Personal sign-ins: 1 already on this Instance (dave).");
	expect(second.stdout).toContain(`Spend of ${month} (UTC): 1 entry already on this Instance, $0.75.`);
	// The objects of the Instance acme-hosted have keys that start with its Instance id: the self-hosted Instance has none of it.
	expect(selfHosted.stdout).not.toContain("dave");
}, 120_000);

it("refuses --instance with no sign-in key of the Instance, and names the variable", async () => {
	const old = join(folder, "data-0.3-hosted");
	const hosted = { ...env, OPEN_SHIP_CONFIG: undefined, OPEN_SHIP_SIGN_IN_KEY: undefined };

	const run = await openShipWith(hosted, ["import-0.3", old, "--instance", "acme-hosted"]);

	expect(run.code).toBe(1);
	expect(run.stderr).toContain("OPEN_SHIP_SIGN_IN_KEY");
}, 120_000);

it("refuses --instance with no sign-in key of the 0.3 Instance, and names its variable", async () => {
	const old = join(folder, "data-0.3-hosted");
	const hosted = { ...env, OPEN_SHIP_CONFIG: undefined, OPEN_SHIP_SIGN_IN_KEY: "the sign-in key of the Instance acme-hosted", OPEN_SHIP_0_3_SIGN_IN_KEY: undefined };

	const run = await openShipWith(hosted, ["import-0.3", old, "--instance", "acme-hosted-2"]);

	expect(run.code).toBe(1);
	expect(run.stdout).toBe("");
	expect(run.stderr).toContain("The environment variable OPEN_SHIP_0_3_SIGN_IN_KEY is not set.");
}, 120_000);

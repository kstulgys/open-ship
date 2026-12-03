// The restart test pattern: a local Rivet host that a Vitest test starts and stops.
// The engine is the rivet-engine binary from npm (@rivetkit/engine-cli), with its data in a temp folder; the node is
// this spike's node.ts in a child process. The fake provider and Forge (src/fakes.ts) must already run.
// Run: bun --bun ../node_modules/.bin/vitest run src/restart.test.ts
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getEnginePath } from "@rivetkit/engine-cli";
import { afterAll, beforeAll, expect, test } from "vitest";

const ENDPOINT = "http://127.0.0.1:6420";
const TOKEN = "spike-test-token";
const FAKES = process.env.FAKES_URL ?? "http://127.0.0.1:7700";
const nodeEnv = { ...process.env, ALCHEMY_STACK_NAME: "spike", ALCHEMY_STAGE: "test", RIVET_ENDPOINT: ENDPOINT, RIVET_TOKEN: TOKEN, RIVET_NAMESPACE: "spike", RIVET_POOL: "default" };
let engine: ChildProcess;
let node: ChildProcess;
const timings: Record<string, number> = {};

const until = async (check: () => Promise<boolean>, ms: number) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check().catch(() => false)) return;
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error("timed out");
};
const api = (path: string, init?: RequestInit) =>
	fetch(ENDPOINT + path, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });
const startNode = async () => {
	const t0 = Date.now();
	const child = spawn("bun", ["src/node.ts"], { env: nodeEnv, stdio: ["ignore", "pipe", "inherit"] });
	await new Promise<void>((resolve) => child.stdout!.on("data", (d) => String(d).includes("node connected") && resolve()));
	timings[`node ${Object.keys(timings).length}`] = Date.now() - t0;
	return child;
};
const caller = (...args: string[]) =>
	new Promise<string>((resolve) => {
		const child = spawn("bun", ["src/caller.ts", ...args], { env: { ...nodeEnv }, stdio: ["ignore", "pipe", "inherit"] });
		let out = "";
		child.stdout!.on("data", (d) => (out += d));
		child.on("exit", () => resolve(out));
	});
const fakesLog = () => fetch(`${FAKES}/log`).then((r) => r.json() as Promise<any[]>);

beforeAll(async () => {
	const data = mkdtempSync(join(tmpdir(), "rivet-"));
	const t0 = Date.now();
	engine = spawn(getEnginePath(), [], {
		env: {
			...process.env,
			RIVET__AUTH__ADMIN_TOKEN: TOKEN,
			RIVET__STORAGE__LOG_DIRECTORY: data,
			RIVET__STORAGE__AUTO_PROVISION_PARTITIONS: "true",
			RIVET__OBJECT_STORAGE__PRIMARY__FILE_SYSTEM__PATH: join(data, "objects"),
			RIVET__TELEMETRY__ENABLED: "false",
			// A test notices a killed node sooner than production does (default: about 45 s from the kill to the resume).
			RIVET__PEGBOARD__NODE_LOST_THRESHOLD: process.env.NODE_LOST_THRESHOLD_MS ?? "5000",
		},
		stdio: ["ignore", "ignore", process.env.ENGINE_STDERR ? "inherit" : "ignore"],
	});
	await until(async () => (await fetch(`${ENDPOINT}/health`)).ok, 30_000);
	timings.engine = Date.now() - t0;
	await until(async () => (await api("/namespaces", { method: "POST", body: JSON.stringify({ name: "spike" }) })).ok, 30_000);
	await api("/pools/default?namespace=spike", { method: "PUT", body: "{}" });
	timings.controlPlaneReady = Date.now() - t0;
	node = await startNode();
}, 60_000);

afterAll(() => {
	node?.kill("SIGKILL");
	engine?.kill("SIGTERM");
	console.log("TIMINGS", JSON.stringify(timings));
});

test("a Run continues after its node is killed, with no second model call for a finished tool call", async () => {
	const run = `vitest-${Date.now()}`;
	await fetch(`${FAKES}/control`, { method: "POST", body: JSON.stringify({ holdAfterToolMs: 60_000, refuse402: [] }) });
	await caller("send", run, `[run ${run}] Review this diff.`);
	await until(async () => (await fakesLog()).some((e) => e.run === run && e.afterTool), 30_000);
	node.kill("SIGKILL");
	await fetch(`${FAKES}/control`, { method: "POST", body: JSON.stringify({ holdAfterToolMs: 0 }) });
	const t0 = Date.now();
	node = await startNode();
	await until(async () => (await caller("history", run)).includes("Review done"), 120_000);
	timings.resumeAfterKill = Date.now() - t0;
	const calls = (await fakesLog()).filter((e) => e.kind === "model-call" && e.run === run);
	expect(calls.filter((c) => !c.afterTool)).toHaveLength(1);
	expect(calls.filter((c) => c.afterTool).length).toBeGreaterThanOrEqual(1);
	const history = await caller("history", run);
	expect(history.match(/"type":"tool"/g)).toHaveLength(1);
}, 180_000);

// A local Rivet engine for the tests: the rivet-engine binary of @rivetkit/engine-cli, with its data in a folder of the
// test and on free ports, and the processes of its pool. `stop` kills each process and waits until it has ended, so no
// engine or node outlives its test file.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { getEnginePath } from "@rivetkit/engine-cli";

const ROOT = join(import.meta.dirname, "..", "..");
const TOKEN = "rivet-test-token";

/** A port that nothing listens on now. */
const LOGS = globalThis.process.env.OPEN_SHIP_RIVET_LOG;
if (LOGS) mkdirSync(LOGS, { recursive: true });

export function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}

/** Kill `process` and resolve when it has ended. */
export function stopProcess(process: ChildProcess | undefined): Promise<void> {
	if (process === undefined || process.exitCode !== null || process.signalCode !== null) return Promise.resolve();
	const ended = new Promise<void>((resolve) => process.once("exit", () => resolve()));
	process.kill("SIGKILL");
	return ended;
}

export class RivetEngine {
	/** What each process of the engine printed, for the message of a failed wait. */
	printed = "";
	readonly #engine: ChildProcess;
	readonly #children = new Set<ChildProcess>();

	readonly endpoint: string;

	private constructor(endpoint: string, engine: ChildProcess) {
		this.endpoint = endpoint;
		this.#engine = engine;
	}

	/**
	 * Start an engine with its data in `folder`, with the namespace `open-ship` and its pool `default`.
	 * `nodeLostMs`: how soon the engine notices a killed node (the default of the engine is about 45 s).
	 */
	static async start(folder: string, options: { nodeLostMs?: number } = {}): Promise<RivetEngine> {
		const [guard, peer, metrics] = [await freePort(), await freePort(), await freePort()];
		const data = join(folder, "rivet");
		const process = spawn(getEnginePath(), [], {
			env: {
				...globalThis.process.env,
				RIVET__AUTH__ADMIN_TOKEN: TOKEN,
				RIVET__GUARD__PORT: String(guard),
				RIVET__API_PEER__PORT: String(peer),
				RIVET__METRICS__PORT: String(metrics),
				RIVET__STORAGE__LOG_DIRECTORY: data,
				RIVET__STORAGE__AUTO_PROVISION_PARTITIONS: "true",
				RIVET__OBJECT_STORAGE__PRIMARY__FILE_SYSTEM__PATH: join(data, "objects"),
				RIVET__TELEMETRY__ENABLED: "false",
				...(options.nodeLostMs !== undefined && {
					RIVET__PEGBOARD__NODE_LOST_THRESHOLD: String(options.nodeLostMs),
				}),
			},
			// OPEN_SHIP_RIVET_LOG names a folder for the log of each engine, to debug a test.
			stdio: LOGS ? ["ignore", openSync(join(LOGS, `engine-${guard}.log`), "a"), openSync(join(LOGS, `engine-${guard}.log`), "a")] : "ignore",
		});
		const engine = new RivetEngine(`http://127.0.0.1:${guard}`, process);
		process.on("exit", (code, signal) => (engine.printed += `\n[the Rivet engine ended: ${signal ?? code}]\n`));
		try {
			await engine.until(async () => (await fetch(`${engine.endpoint}/health`)).ok, 30_000, "the Rivet engine");
			await engine.until(async () => (await engine.api("/namespaces", { method: "POST", body: JSON.stringify({ name: "open-ship" }) })).ok, 30_000, "the namespace");
			await engine.api("/pools/default?namespace=open-ship", { method: "PUT", body: "{}" });
		} catch (error) {
			await engine.stop();
			throw error;
		}
		return engine;
	}

	/** The variables that reach this engine as the Instance stack: a node, `open-ship serve` and the Operator commands read them. */
	get env(): Record<string, string> {
		return {
			ALCHEMY_STACK_NAME: "open-ship",
			ALCHEMY_STAGE: "test",
			RIVET_ENDPOINT: this.endpoint,
			RIVET_TOKEN: TOKEN,
			RIVET_NAMESPACE: "open-ship",
			RIVET_POOL: "default",
		};
	}

	/** Call the API of the engine. */
	api(path: string, init?: RequestInit): Promise<Response> {
		return fetch(this.endpoint + path, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });
	}

	/** Resolve when `check` holds; reject after `ms` with what the processes printed. */
	async until(check: () => Promise<boolean> | boolean, ms: number, what: string): Promise<void> {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			if (await Promise.resolve().then(check).catch(() => false)) return;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		throw new Error(`Timed out: ${what}. The processes printed:\n${this.printed.slice(-6000)}`);
	}

	/** Run `bun <args>` in the repository with `env`; resolve when it prints a line that matches `line`. */
	spawn(args: readonly string[], env: Record<string, string | undefined>, line: RegExp): Promise<{ process: ChildProcess; match: RegExpMatchArray }> {
		const started = spawn("bun", args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
		this.#children.add(started);
		started.once("exit", () => this.#children.delete(started));
		let output = "";
		return new Promise((resolve, reject) => {
			const read = (data: Buffer) => {
				output += String(data);
				this.printed += String(data);
				const match = line.exec(output);
				if (match) resolve({ process: started, match });
			};
			started.stdout!.on("data", read);
			started.stderr!.on("data", read);
			started.on("exit", (code) => reject(new Error(`bun ${args.join(" ")} ended with ${code}:\n${output.slice(-4000)}`)));
		});
	}

	/**
	 * Start a node of the pool. By default it hosts the Instance program, with the Instance config at OPEN_SHIP_CONFIG of
	 * `env`; `main` names another module for the node to run.
	 */
	async startNode(env: Record<string, string | undefined>, main = "test/harness/rivet-node.ts"): Promise<ChildProcess> {
		return (await this.spawn([main], env, /connected|runner.*started|Rivet node/i)).process;
	}

	/** Kill each process that `spawn` started, then the engine, and wait until all have ended. */
	async stop(): Promise<void> {
		await Promise.all([...this.#children].map(stopProcess));
		await stopProcess(this.#engine);
	}
}

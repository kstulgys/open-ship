// Drive an Instance stack the way an Operator does: `bun alchemy plan`, `deploy` and `destroy` from the repo root. Each
// stack has its own stack state folder (ALCHEMY_DIR), its own ports and, with the fake docker CLI, its own fake Docker
// state, so tests do not share a stack with each other or with the Operator's own .alchemy folder.
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REPO = resolve(import.meta.dirname, "../..");
export const FAKE_DOCKER = join(REPO, "test/stack/fake-docker");

export interface CliResult {
	readonly code: number | null;
	/** stdout and stderr of the command, in the order it printed them. */
	readonly output: string;
}

/** A port that no process listens on now, and `count - 1` more after it. */
export async function freePorts(count = 1): Promise<number> {
	for (;;) {
		const first = 20_000 + Math.floor(Math.random() * 20_000);
		const free = await Promise.all(Array.from({ length: count }, (_, i) => isFree(first + i)));
		if (free.every(Boolean)) return first;
	}
}

function isFree(port: number): Promise<boolean> {
	return new Promise((done) => {
		const server = createServer();
		server.once("error", () => done(false));
		server.listen(port, "0.0.0.0", () => server.close(() => done(true)));
	});
}

/** Put the Docker engine in swarm mode when it is not; true when this call did it. */
function joinSwarm(): boolean {
	const state = spawnSync("docker", ["info", "--format", "{{.Swarm.LocalNodeState}}"], { encoding: "utf8" });
	if (state.stdout.trim() === "active") return false;
	const init = spawnSync("docker", ["swarm", "init", "--advertise-addr", "127.0.0.1"], { encoding: "utf8" });
	if (init.status !== 0) throw new Error(`docker swarm init failed: ${init.stderr}`);
	return true;
}

export class StackCli {
	readonly folder: string;
	readonly stage: string;
	readonly env: Record<string, string>;
	/** True when this stack put the Docker engine in swarm mode, so that dispose() takes it out again. */
	private readonly joinedSwarm: boolean;

	private constructor(folder: string, stage: string, env: Record<string, string>, joinedSwarm: boolean) {
		this.folder = folder;
		this.stage = stage;
		this.env = env;
		this.joinedSwarm = joinedSwarm;
	}

	/**
	 * The Docker option of the Instance stack for `stage`, on the fake docker CLI unless `docker` is "real". The Docker
	 * option runs swarm services on overlay networks, so on real Docker the engine must be in swarm mode: when it is not,
	 * this runs `docker swarm init`, and dispose() leaves the swarm again (as test/stack/smoke.sh does).
	 */
	static async docker(options: { stage: string; env?: Record<string, string>; docker?: "fake" | "real" }): Promise<StackCli> {
		const folder = await mkdtemp(join(tmpdir(), "open-ship-stack-"));
		const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPEN_SHIP_") && !key.startsWith("ALCHEMY_")));
		const env: Record<string, string> = {
			...(inherited as Record<string, string>),
			ALCHEMY_DIR: join(folder, ".alchemy"),
			ALCHEMY_STATE_PASSPHRASE: "instance-stack-test-passphrase",
			OPEN_SHIP_HOST: "docker",
			OPEN_SHIP_CONFIG: join(REPO, "open-ship.example.yml"),
			OPEN_SHIP_PORT: String(await freePorts()),
			OPEN_SHIP_RIVET_PORT: String(await freePorts(3)),
			...(options.docker === "real" ? {} : { DOCKER_BIN: FAKE_DOCKER, FAKE_DOCKER_STATE: join(folder, "docker") }),
			...options.env,
		};
		return new StackCli(folder, options.stage, env, options.docker === "real" && joinSwarm());
	}

	/** The URL of the Instance's HTTP server on this machine. */
	get url(): string {
		return `http://127.0.0.1:${this.env.OPEN_SHIP_PORT}`;
	}

	plan(env: Record<string, string> = {}): Promise<CliResult> {
		return this.run(["plan", "--stage", this.stage], env);
	}

	deploy(env: Record<string, string> = {}): Promise<CliResult> {
		return this.run(["deploy", "--stage", this.stage, "--yes"], env);
	}

	destroy(env: Record<string, string> = {}): Promise<CliResult> {
		return this.run(["destroy", "--stage", this.stage, "--yes"], env);
	}

	/** Destroy what is left of the stack, then delete its folders. */
	async dispose(): Promise<void> {
		await this.destroy({ OPEN_SHIP_PROTECTED_STAGES: "none" });
		if (this.joinedSwarm) spawnSync("docker", ["swarm", "leave", "--force"], { stdio: "ignore" });
		await rm(this.folder, { recursive: true, force: true });
	}

	private run(args: string[], env: Record<string, string>): Promise<CliResult> {
		return new Promise((done) => {
			const child = spawn("bun", ["alchemy", ...args, "--no-input"], { cwd: REPO, env: { ...this.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
			let output = "";
			child.stdout.on("data", (chunk) => (output += chunk));
			child.stderr.on("data", (chunk) => (output += chunk));
			child.on("close", (code) => done({ code, output }));
		});
	}
}

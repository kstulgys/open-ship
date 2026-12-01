// A Docker host for tests: the fake docker CLI (fake-docker-cli.ts) on a folder of its own. A docker Sandbox backend
// that the test makes with `onPath` runs its docker commands against it.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shellQuote } from "../../src/sandbox/sandbox-parts.ts";

const CLI = join(import.meta.dirname, "fake-docker-cli.ts");
const PREFIX = "open-ship-";

export class FakeDocker {
	/** The data folder for a backend on this Docker host. */
	readonly dataDir: string;
	readonly #folder: string;

	private constructor(folder: string) {
		this.#folder = folder;
		this.dataDir = join(folder, "data");
	}

	static async create(): Promise<FakeDocker> {
		const folder = await mkdtemp(join(tmpdir(), "open-ship-docker-"));
		await mkdir(join(folder, "bin"));
		await mkdir(join(folder, "containers"));
		const docker = join(folder, "bin", "docker");
		await writeFile(docker, `#!/bin/sh\nexec ${[process.execPath, "--no-warnings", CLI, folder].map(shellQuote).join(" ")} "$@"\n`);
		await chmod(docker, 0o755);
		return new FakeDocker(folder);
	}

	/** Run `make` with the fake docker CLI first on PATH. The docker backend reads PATH when it is made. */
	onPath<T>(make: () => T): T {
		const path = process.env.PATH;
		process.env.PATH = `${join(this.#folder, "bin")}:${path ?? ""}`;
		try {
			return make();
		} finally {
			process.env.PATH = path;
		}
	}

	/** The ids of the Sandboxes whose containers exist, sorted. */
	async live(): Promise<string[]> {
		const names = await readdir(join(this.#folder, "containers"));
		return names.filter((name) => name.startsWith(PREFIX)).map((name) => name.slice(PREFIX.length)).sort();
	}

	/** A container for Sandbox `id` with no ready marker, as a crash in the middle of `create` leaves it. */
	async addHalfMade(id: string): Promise<void> {
		this.#docker(["run", "-d", "--name", `${PREFIX}${id}`, "debian:12", "infinity"]);
	}

	/** From now on, `docker inspect` reports this network mode for every container. */
	reportNetwork(mode: string): void {
		writeFileSync(join(this.#folder, "report-network"), mode);
	}

	/** From now on, every docker command fails because the Docker daemon cannot be reached. */
	stopDaemon(): void {
		writeFileSync(join(this.#folder, "daemon-down"), "");
	}

	/** Stop the container of Sandbox `id`, as a restart of the Docker host does. */
	async stop(id: string): Promise<void> {
		const file = join(this.#folder, "containers", `${PREFIX}${id}`, "config.json");
		await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), running: false }));
	}

	/** Whether the container of Sandbox `id` runs. */
	async running(id: string): Promise<boolean> {
		return this.#config(id).then((config) => config.running as boolean);
	}

	/** The labels of the container of Sandbox `id`. */
	async labels(id: string): Promise<Record<string, string>> {
		return this.#config(id).then((config) => config.labels as Record<string, string>);
	}

	async dispose(): Promise<void> {
		await rm(this.#folder, { recursive: true, force: true });
	}

	async #config(id: string): Promise<Record<string, unknown>> {
		return JSON.parse(await readFile(join(this.#folder, "containers", `${PREFIX}${id}`, "config.json"), "utf8"));
	}

	#docker(argv: readonly string[]): void {
		const r = spawnSync(join(this.#folder, "bin", "docker"), argv, { encoding: "utf8" });
		if (r.status !== 0) throw new Error(`fake docker ${argv[0]} failed: ${r.stderr}`);
	}
}

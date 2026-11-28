// The Sandbox module: the isolated workspace where a Steward session runs commands on a copy of a pull request branch.
// A Sandbox gets code as a git bundle and gives new commits back as a git bundle, so it never needs the Forge token.
// Every command runs with a fixed, small environment plus the variables that its Sandbox environment names; the
// Instance config refuses an environment that names one of the Instance's own secrets (ADR 0005).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { packagedDaemon } from "@earendil-works/pi-env";
import {
	DOCKER_SETTING_NAMES,
	type RemoteDockerHost,
	type SandboxEnvironment,
	type SandboxSettings,
} from "../instance-config/instance-config.ts";
import { exists } from "../shared/files.ts";
import { e2bBackend } from "./e2b.ts";

/**
 * How the coding tools reach a Sandbox. `host`: processes and files on the Instance host, in `cwd`. `daemon`: a pi-env
 * daemon that `command` starts in the Sandbox. Commands get exactly `env`, never the Instance environment.
 */
export type ExecTarget =
	| { readonly kind: "host"; readonly id: string; readonly cwd: string; readonly env: Readonly<Record<string, string>> }
	| {
			readonly kind: "daemon";
			readonly id: string;
			readonly cwd: string;
			readonly env: Readonly<Record<string, string>>;
			readonly command: readonly string[];
	  };

export interface SandboxSpec {
	/** A name made of letters, digits and dashes. The same id finds the same Sandbox after a restart. */
	readonly id: string;
	/** A git bundle with the history of `sha` (see `Forge.exportBranch`). */
	readonly bundle: Uint8Array;
	readonly branch: string;
	readonly sha: string;
	/** The name of the Sandbox environment; the Sandbox keeps it, so `open` after a restart finds the same one. */
	readonly environment: string;
}

export interface RunResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

export interface Sandbox {
	readonly id: string;
	readonly target: ExecTarget;
	readonly environment: SandboxEnvironment;
	/** Run a program (no shell) in the workspace. */
	run(argv: readonly string[]): Promise<RunResult>;
	/** Commit every change in the workspace with `message`. False when nothing changed. */
	commitAll(message: string): Promise<boolean>;
	/** The commit the workspace has checked out. */
	head(): Promise<string>;
	/** Fetch the `refs/open-ship/*` refs of a git bundle (see `Forge.exportBranch`) into the workspace. */
	fetch(bundle: Uint8Array): Promise<void>;
	/** A git bundle of the commits after `sinceSha` up to the checked-out commit; `undefined` when there are none. */
	exportCommits(sinceSha: string): Promise<Uint8Array | undefined>;
	/** Remove the Sandbox and everything in it. */
	dispose(): Promise<void>;
}

export interface SandboxBackend {
	readonly kind: SandboxSettings["backend"];
	/** Create a Sandbox with a checkout of `spec.branch` at `spec.sha`, or return the one that `spec.id` already names. */
	create(spec: SandboxSpec): Promise<Sandbox>;
	/** The Sandbox with this id, if it exists and is ready. */
	open(id: string): Promise<Sandbox | undefined>;
	/**
	 * Start one Sandbox of `environment` with no code, run `git --version` in it and remove it. Returns what git printed;
	 * throws with the error when the backend cannot do this (`check-config`).
	 */
	check(environment: SandboxEnvironment): Promise<string>;
}

const GIT_NAME = "Open Ship Steward";
const GIT_EMAIL = "open-ship-steward@users.noreply.github.com";

export function createSandboxBackend(settings: SandboxSettings, dataDir: string): SandboxBackend {
	switch (settings.backend) {
		case "docker":
			return dockerBackend(settings, dataDir);
		case "e2b":
			return e2bBackend(settings, dataDir);
		case "local":
			return localBackend(settings, join(dataDir, "sandboxes"));
	}
}

/** The environment that `name` names. A Sandbox from before environments existed has no name: it gets the default. */
export function environmentOf(settings: SandboxSettings, name: string | undefined): SandboxEnvironment | undefined {
	return settings.environments.get(name || settings.defaultEnvironment);
}

export function mustEnvironment(settings: SandboxSettings, name: string): SandboxEnvironment {
	const environment = environmentOf(settings, name);
	if (!environment) throw new Error(`No Sandbox environment named ${name}`);
	return environment;
}

export function checkId(id: string): void {
	if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new Error(`Bad Sandbox id: ${id}`);
}

/** Git work that is the same for every backend, written over `run` and `readBytes`. */
export function sandboxOf(parts: {
	id: string;
	target: ExecTarget;
	environment: SandboxEnvironment;
	run(argv: readonly string[]): Promise<RunResult>;
	readBytes(path: string): Promise<Uint8Array>;
	writeBytes(path: string, bytes: Uint8Array): Promise<void>;
	tmp: string;
	dispose(): Promise<void>;
}): Sandbox {
	const must = async (argv: readonly string[]): Promise<string> => {
		const result = await parts.run(argv);
		if (result.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in the Sandbox: ${result.stderr.trim()}`);
		return result.stdout.trim();
	};
	return {
		id: parts.id,
		target: parts.target,
		environment: parts.environment,
		run: parts.run,
		async commitAll(message) {
			if ((await must(["git", "status", "--porcelain"])) === "") return false;
			await must(["git", "add", "-A"]);
			await must(["git", "commit", "-q", "--no-verify", "-m", message]);
			return true;
		},
		head: () => must(["git", "rev-parse", "HEAD"]),
		async fetch(bundle) {
			const path = `${parts.tmp}/open-ship-fetch.bundle`;
			await parts.writeBytes(path, bundle);
			try {
				await must(["git", "fetch", "-q", "--no-tags", path, "+refs/open-ship/*:refs/open-ship/*"]);
			} finally {
				await parts.run(["rm", "-f", path]);
			}
		},
		async exportCommits(sinceSha) {
			const path = `${parts.tmp}/open-ship-export.bundle`;
			const result = await parts.run(["git", "bundle", "create", "-q", path, `${sinceSha}..HEAD`]);
			if (result.exitCode !== 0) {
				if (/empty bundle/i.test(result.stderr)) return undefined;
				throw new Error(`git bundle failed in the Sandbox: ${result.stderr.trim()}`);
			}
			const bytes = await parts.readBytes(path);
			await parts.run(["rm", "-f", path]);
			return bytes;
		},
		dispose: parts.dispose,
	};
}

/** Fill an empty workspace from a bundle: fetch it, check out the branch, and set the commit identity. */
export async function checkout(run: (argv: readonly string[]) => Promise<RunResult>, bundlePath: string, spec: SandboxSpec) {
	for (const argv of [
		["git", "init", "-q"],
		["git", "fetch", "-q", "--no-tags", bundlePath, "+refs/open-ship/*:refs/open-ship/*"],
		["git", "checkout", "-q", "-B", spec.branch, spec.sha],
		["git", "config", "user.name", GIT_NAME],
		["git", "config", "user.email", GIT_EMAIL],
	]) {
		const result = await run(argv);
		if (result.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in the Sandbox: ${result.stderr.trim()}`);
	}
}

function spawnCollect(command: string, argv: readonly string[], options: { cwd?: string; env: Record<string, string> }) {
	return new Promise<{ exitCode: number; stdout: Buffer; stderr: string }>((resolve, reject) => {
		const child = spawn(command, argv, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on("data", (c: Buffer) => out.push(c));
		child.stderr.on("data", (c: Buffer) => err.push(c));
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ exitCode: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }),
		);
	});
}

// ---------------------------------------------------------------------------------------------------------------
// Local backend: a folder on the host. For development and tests only: commands run as the Instance user and can
// read anything that user can read. It keeps the Instance environment out of commands, and nothing more.

function localBackend(settings: SandboxSettings, root: string): SandboxBackend {
	const paths = (id: string) => {
		const base = join(root, id);
		return {
			base,
			workspace: join(base, "workspace"),
			home: join(base, "home"),
			tmp: join(base, "tmp"),
			ready: join(base, ".ready"),
			// The name of the Sandbox environment, never its values.
			environment: join(base, "environment"),
		};
	};

	function make(id: string, environment: SandboxEnvironment): Sandbox {
		const p = paths(id);
		// The fixed variables win over a variable of the same name in the environment.
		const env = {
			...environment.env,
			PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
			HOME: p.home,
			TMPDIR: p.tmp,
			LANG: "C.UTF-8",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
		};
		const run = async (argv: readonly string[]): Promise<RunResult> => {
			const [command, ...args] = argv as [string, ...string[]];
			const r = await spawnCollect(command, args, { cwd: p.workspace, env });
			return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
		};
		return sandboxOf({
			id,
			target: { kind: "host", id: `sandbox:local:${id}`, cwd: p.workspace, env },
			environment,
			run,
			readBytes: (path) => readFile(path),
			writeBytes: (path, bytes) => writeFile(path, bytes),
			tmp: p.tmp,
			dispose: () => rm(p.base, { recursive: true, force: true }),
		});
	}

	async function open(id: string): Promise<Sandbox | undefined> {
		checkId(id);
		const p = paths(id);
		if (!(await exists(p.ready))) return undefined;
		const name = (await exists(p.environment)) ? (await readFile(p.environment, "utf8")).trim() : undefined;
		const environment = environmentOf(settings, name);
		return environment && make(id, environment);
	}

	return {
		kind: "local",
		open,
		async check(environment) {
			await mkdir(root, { recursive: true });
			const base = await mkdtemp(join(root, "check-"));
			try {
				const env = { ...environment.env, PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: base, LANG: "C.UTF-8" };
				const r = await spawnCollect("git", ["--version"], { cwd: base, env });
				if (r.exitCode !== 0) throw new Error(`git --version failed: ${r.stderr.trim()}`);
				return r.stdout.toString("utf8").trim();
			} finally {
				await rm(base, { recursive: true, force: true });
			}
		},
		async create(spec) {
			const opened = await open(spec.id);
			if (opened) return opened;
			const p = paths(spec.id);
			const environment = mustEnvironment(settings, spec.environment);
			await rm(p.base, { recursive: true, force: true });
			for (const dir of [p.workspace, p.home, p.tmp]) await mkdir(dir, { recursive: true });
			await writeFile(p.environment, environment.name);
			const sandbox = make(spec.id, environment);
			const bundlePath = join(p.tmp, "open-ship-import.bundle");
			await writeFile(bundlePath, spec.bundle);
			await checkout(sandbox.run, bundlePath, spec);
			await rm(bundlePath, { force: true });
			await writeFile(p.ready, "");
			return sandbox;
		},
	};
}


// ---------------------------------------------------------------------------------------------------------------
// Docker backend: one container per Steward session, with resource limits. Network egress is on unless the Sandbox
// environment turns it off. The container gets no Forge token, and only the Instance variables that its environment
// names.

const DOCKER_ENV = {
	PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	HOME: "/root",
	LANG: "C.UTF-8",
	GIT_TERMINAL_PROMPT: "0",
};
const WORKSPACE = "/workspace";
const DAEMON_PATH = "/usr/local/bin/pi-env";
/** A file that `create` writes last, so a half-made container is never taken for a ready Sandbox. */
const READY_FILE = "/.open-ship-ready";
/** The container label that keeps the name of the Sandbox environment. */
const ENVIRONMENT_LABEL = "open-ship.environment";

/**
 * How the Instance's own docker commands reach the daemon. Without a remote Docker host: the Docker variables of the
 * Instance environment. With one: `DOCKER_HOST` and, for `tcp://`, TLS with the cert folder; for `ssh://`, an ssh
 * wrapper first on `PATH` that adds the key. Commands in a Sandbox never get these (ADR 0006).
 */
function dockerClient(remote: RemoteDockerHost | undefined, dataDir: string) {
	const basePath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
	const sshFolder = join(dataDir, "docker-ssh");
	const viaSsh = remote?.url.startsWith("ssh://") ?? false;
	let sshReady: Promise<void> | undefined;

	/**
	 * Docker commands get only the variables Docker needs to reach its daemon, never the Instance secrets. `extra`: the
	 * variables of a Sandbox environment, which `docker exec -e NAME` passes on without putting the value in its arguments.
	 */
	function env(extra: Readonly<Record<string, string>>): Record<string, string> {
		const result: Record<string, string> = { ...extra, PATH: basePath };
		if (process.env.HOME !== undefined) result.HOME = process.env.HOME;
		if (!remote) {
			for (const name of DOCKER_SETTING_NAMES) {
				const value = process.env[name];
				if (value !== undefined) result[name] = value;
			}
			return result;
		}
		for (const name of DOCKER_SETTING_NAMES) delete result[name];
		result.DOCKER_HOST = remote.url;
		if (remote.certDir) {
			result.DOCKER_TLS_VERIFY = "1";
			result.DOCKER_CERT_PATH = remote.certDir;
		}
		if (viaSsh) result.PATH = `${sshFolder}:${basePath}`;
		return result;
	}

	/**
	 * The docker CLI runs `ssh` from `PATH` for an `ssh://` host. The wrapper adds the key and keeps the host keys on the
	 * data volume: the first connection records the host key, and a changed host key is refused.
	 */
	function prepareSsh(): Promise<void> {
		sshReady ??= (async () => {
			const ssh = findOnPath("ssh", basePath);
			if (!ssh) throw new Error("No ssh client on PATH: the docker backend needs one for an ssh:// docker_host");
			await mkdir(sshFolder, { recursive: true, mode: 0o700 });
			const options = [
				...(remote?.sshKeyFile ? ["-i", remote.sshKeyFile, "-o", "IdentitiesOnly=yes"] : []),
				"-o",
				"BatchMode=yes",
				"-o",
				"StrictHostKeyChecking=accept-new",
				"-o",
				`UserKnownHostsFile=${join(sshFolder, "known_hosts")}`,
			];
			const wrapper = join(sshFolder, "ssh");
			await writeFile(wrapper, `#!/bin/sh\nexec ${[ssh, ...options].map(shellQuote).join(" ")} "$@"\n`);
			await chmod(wrapper, 0o700);
		})();
		sshReady.catch(() => (sshReady = undefined));
		return sshReady;
	}

	async function docker(
		argv: readonly string[],
		extra: Readonly<Record<string, string>> = {},
	): Promise<{ exitCode: number; stdout: Buffer; stderr: string }> {
		if (viaSsh) await prepareSsh();
		return spawnCollect("docker", argv, { env: env(extra) });
	}

	async function dockerMust(argv: readonly string[]): Promise<string> {
		const r = await docker(argv);
		if (r.exitCode !== 0) throw new Error(`docker ${argv[0]} failed: ${r.stderr.trim()}`);
		return r.stdout.toString("utf8").trim();
	}

	/**
	 * A docker command for another program to start, such as the pi-env connection, which would give it the whole
	 * Instance environment: `env -i` gives it only the variables of `env`, and so the same daemon.
	 */
	function command(argv: readonly string[]): string[] {
		return ["env", "-i", ...Object.entries(env({})).map(([k, v]) => `${k}=${v}`), "docker", ...argv];
	}

	return { docker, dockerMust, command };
}

function findOnPath(command: string, path: string): string | undefined {
	for (const dir of path.split(":")) {
		if (dir === "") continue;
		const candidate = join(dir, command);
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {}
	}
	return undefined;
}

export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The pi-env daemon build for the machine of the Docker daemon, which can differ from the Instance host. */
async function containerArch(dockerMust: (argv: readonly string[]) => Promise<string>, container: string): Promise<"x64" | "arm64"> {
	const machine = await dockerMust(["exec", container, "uname", "-m"]);
	return machine === "aarch64" || machine === "arm64" ? "arm64" : "x64";
}

/** `hostTmp`: where bundles wait on the Instance host before `docker cp`. It is on the data volume, because the image
 * runs with a read-only root file system. Nothing goes in as a bind mount, so a remote Docker daemon works the same. */
function dockerBackend(settings: SandboxSettings, dataDir: string): SandboxBackend {
	const hostTmp = join(dataDir, "tmp");
	const { docker, dockerMust, command } = dockerClient(settings.dockerHost, dataDir);
	const hostFolder = async (prefix: string) => {
		await mkdir(hostTmp, { recursive: true });
		return mkdtemp(join(hostTmp, prefix));
	};
	const name = (id: string) => `open-ship-${id}`;
	const envArgs = Object.entries(DOCKER_ENV).flatMap(([k, v]) => ["-e", `${k}=${v}`]);

	/** Start a container of `environment` that waits for `docker exec` commands. */
	async function start(container: string, environment: SandboxEnvironment): Promise<void> {
		await dockerMust([
			"run",
			"-d",
			"--name",
			container,
			"--label",
			"open-ship.sandbox=1",
			"--label",
			`${ENVIRONMENT_LABEL}=${environment.name}`,
			...(environment.network === "off" ? ["--network", "none"] : []),
			"--pids-limit",
			"1024",
			...(settings.memory ? ["--memory", settings.memory] : []),
			...(settings.cpus ? ["--cpus", String(settings.cpus)] : []),
			"-w",
			"/",
			...envArgs,
			"--entrypoint",
			"sleep",
			environment.image,
			"infinity",
		]);
	}

	function make(id: string, environment: SandboxEnvironment): Sandbox {
		const container = name(id);
		// The fixed variables win over a variable of the same name in the environment.
		const own = Object.keys(environment.env).filter((k) => !(k in DOCKER_ENV));
		const ownArgs = own.flatMap((k) => ["-e", k]);
		const run = async (argv: readonly string[]): Promise<RunResult> => {
			const r = await docker(["exec", "-w", WORKSPACE, ...ownArgs, ...envArgs, container, ...argv], environment.env);
			return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
		};
		return sandboxOf({
			id,
			target: {
				kind: "daemon",
				id: `sandbox:docker:${id}`,
				cwd: WORKSPACE,
				env: { ...environment.env, ...DOCKER_ENV },
				command: command(["exec", "-i", "-w", WORKSPACE, container, DAEMON_PATH]),
			},
			environment,
			run,
			async readBytes(path) {
				const r = await docker(["exec", container, "cat", path]);
				if (r.exitCode !== 0) throw new Error(`Cannot read ${path} in the Sandbox: ${r.stderr.trim()}`);
				return r.stdout;
			},
			async writeBytes(path, bytes) {
				const host = await hostFolder("open-ship-bundle-");
				try {
					await writeFile(join(host, "data"), bytes);
					await dockerMust(["cp", join(host, "data"), `${container}:${path}`]);
				} finally {
					await rm(host, { recursive: true, force: true });
				}
			},
			tmp: "/tmp",
			async dispose() {
				await docker(["rm", "-f", container]);
			},
		});
	}

	/** The environment of a ready Sandbox, from the label of its container; `undefined` when it is not ready. */
	async function ready(id: string): Promise<SandboxEnvironment | undefined> {
		const r = await docker(["inspect", "-f", `{{.State.Running}} {{index .Config.Labels "${ENVIRONMENT_LABEL}"}}`, name(id)]);
		if (r.exitCode !== 0) return undefined;
		const [running, label] = r.stdout.toString("utf8").trim().split(" ");
		// A stopped container (after a host restart) starts again with its files.
		if (running !== "true" && (await docker(["start", name(id)])).exitCode !== 0) return undefined;
		if ((await docker(["exec", name(id), "test", "-e", READY_FILE])).exitCode !== 0) return undefined;
		return environmentOf(settings, label === "<no value>" ? undefined : label);
	}

	async function open(id: string): Promise<Sandbox | undefined> {
		checkId(id);
		const environment = await ready(id);
		return environment && make(id, environment);
	}

	return {
		kind: "docker",
		open,
		async check(environment) {
			const container = name(`check-${randomBytes(6).toString("hex")}`);
			try {
				await start(container, environment);
				return await dockerMust(["exec", container, "git", "--version"]);
			} finally {
				await docker(["rm", "-f", container]).catch(() => undefined);
			}
		},
		async create(spec) {
			const opened = await open(spec.id);
			if (opened) return opened;
			const environment = mustEnvironment(settings, spec.environment);
			const container = name(spec.id);
			await docker(["rm", "-f", container]);
			await start(container, environment);
			await dockerMust(["exec", container, "mkdir", "-p", WORKSPACE]);
			await dockerMust(["cp", packagedDaemon({ platform: "linux", arch: await containerArch(dockerMust, container) }), `${container}:${DAEMON_PATH}`]);
			const host = await hostFolder("open-ship-bundle-");
			try {
				await writeFile(join(host, "in.bundle"), spec.bundle);
				await dockerMust(["cp", join(host, "in.bundle"), `${container}:/tmp/open-ship-import.bundle`]);
			} finally {
				await rm(host, { recursive: true, force: true });
			}
			const sandbox = make(spec.id, environment);
			await checkout(sandbox.run, "/tmp/open-ship-import.bundle", spec);
			await dockerMust(["exec", container, "sh", "-c", `rm -f /tmp/open-ship-import.bundle && touch ${READY_FILE}`]);
			return sandbox;
		},
	};
}

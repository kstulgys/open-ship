// The docker Sandbox backend: one container per Steward session, with resource limits. Network egress is on unless the
// Sandbox environment turns it off. The container gets no Forge token, and only the Instance variables that its
// environment names. It keeps its own create, open, destroy and check until it becomes a Sandbox driver.
import { randomBytes } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { packagedDaemon } from "@earendil-works/pi-env";
import {
	DOCKER_SETTING_NAMES,
	type RemoteDockerHost,
	type SandboxEnvironment,
	type SandboxSettings,
} from "../instance-config/instance-config.ts";
import {
	checkId,
	checkout,
	DAEMON_PATH,
	daemonArch,
	READY_FILE,
	type RunResult,
	type Sandbox,
	type SandboxBackend,
	sandboxOf,
	shellQuote,
	spawnCollect,
	WORKSPACE,
} from "./sandbox-parts.ts";

const DOCKER_ENV = {
	PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	HOME: "/root",
	LANG: "C.UTF-8",
	GIT_TERMINAL_PROMPT: "0",
};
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

/** The pi-env daemon build for the machine of the Docker daemon, which can differ from the Instance host. */
async function containerArch(dockerMust: (argv: readonly string[]) => Promise<string>, container: string): Promise<"x64" | "arm64"> {
	return daemonArch(await dockerMust(["exec", container, "uname", "-m"]));
}

/** `hostTmp`: where bundles wait on the Instance host before `docker cp`. It is on the data volume, because the image
 * runs with a read-only root file system. Nothing goes in as a bind mount, so a remote Docker daemon works the same. */
export function dockerBackend(settings: SandboxSettings, dataDir: string): SandboxBackend {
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
			dispose: () => destroy(id),
		});
	}

	/** Remove the container of Sandbox `id`. A container that does not exist is no error. */
	async function destroy(id: string): Promise<void> {
		checkId(id);
		const r = await docker(["rm", "-f", name(id)]);
		if (r.exitCode !== 0 && !/no such container/i.test(r.stderr)) throw new Error(`docker rm failed: ${r.stderr.trim()}`);
	}

	/** Whether the container of Sandbox `id` exists, runs and has the ready file. */
	async function ready(id: string): Promise<boolean> {
		const r = await docker(["inspect", "-f", "{{.State.Running}}", name(id)]);
		if (r.exitCode !== 0) return false;
		// A stopped container (after a host restart) starts again with its files.
		if (r.stdout.toString("utf8").trim() !== "true" && (await docker(["start", name(id)])).exitCode !== 0) return false;
		return (await docker(["exec", name(id), "test", "-e", READY_FILE])).exitCode === 0;
	}

	async function open(id: string, environment: SandboxEnvironment): Promise<Sandbox | undefined> {
		checkId(id);
		return (await ready(id)) ? make(id, environment) : undefined;
	}

	return {
		kind: "docker",
		open,
		destroy,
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
			const opened = await open(spec.id, spec.environment);
			if (opened) return opened;
			const container = name(spec.id);
			await docker(["rm", "-f", container]);
			await start(container, spec.environment);
			await dockerMust(["exec", container, "mkdir", "-p", WORKSPACE]);
			await dockerMust(["cp", packagedDaemon({ platform: "linux", arch: await containerArch(dockerMust, container) }), `${container}:${DAEMON_PATH}`]);
			const host = await hostFolder("open-ship-bundle-");
			try {
				await writeFile(join(host, "in.bundle"), spec.bundle);
				await dockerMust(["cp", join(host, "in.bundle"), `${container}:/tmp/open-ship-import.bundle`]);
			} finally {
				await rm(host, { recursive: true, force: true });
			}
			const sandbox = make(spec.id, spec.environment);
			await checkout(sandbox.run, "/tmp/open-ship-import.bundle", spec);
			await dockerMust(["exec", container, "sh", "-c", `rm -f /tmp/open-ship-import.bundle && touch ${READY_FILE}`]);
			return sandbox;
		},
	};
}

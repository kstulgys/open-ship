// The docker Sandbox backend: one container per Steward session, with resource limits. Network egress is on unless the
// Sandbox environment turns it off. The container gets no Forge token, and only the Instance variables that its
// environment names. A container of a `network: off` environment runs with no network, and the Sandbox lifecycle reads
// the network mode of the container back.
import { accessSync, constants } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DOCKER_SETTING_NAMES, type RemoteDockerHost, type SandboxSettings } from "../instance-config/instance-config.ts";
import { DAEMON_PATH, READY_FILE, type SandboxDriver, type SandboxLayout, shellQuote, spawnCollect, WORKSPACE } from "./sandbox-parts.ts";

const DOCKER_ENV = {
	PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	HOME: "/root",
	LANG: "C.UTF-8",
	GIT_TERMINAL_PROMPT: "0",
};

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
		input?: Uint8Array,
	): Promise<{ exitCode: number; stdout: Buffer; stderr: string }> {
		if (viaSsh) await prepareSsh();
		return spawnCollect("docker", argv, { env: env(extra), input });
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

/** `hostTmp`: where files wait on the Instance host before `docker cp`. It is on the data volume, because the image
 * runs with a read-only root file system. Nothing goes in as a bind mount, so a remote Docker daemon works the same. */
export function dockerDriver(settings: SandboxSettings, dataDir: string): SandboxDriver {
	const hostTmp = join(dataDir, "tmp");
	const { docker, dockerMust, command } = dockerClient(settings.dockerHost, dataDir);
	const name = (id: string) => `open-ship-${id}`;
	const envArgs = Object.entries(DOCKER_ENV).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
	const layout: SandboxLayout = { home: DOCKER_ENV.HOME, workspace: WORKSPACE, daemon: DAEMON_PATH, tmp: "/tmp", ready: READY_FILE };

	return {
		kind: "docker",
		enforcesNetwork: true,
		/** A container of `environment` that waits for `docker exec` commands. */
		async start(id, environment) {
			await dockerMust([
				"run",
				"-d",
				"--name",
				name(id),
				"--label",
				"open-ship.sandbox=1",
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
			await dockerMust(["exec", name(id), "mkdir", "-p", layout.home]);
		},
		async find(id) {
			const r = await docker(["inspect", "-f", "{{.State.Running}}", name(id)]);
			if (r.exitCode !== 0) return false;
			// A stopped container (after a restart of the Docker host) starts again with its files.
			return r.stdout.toString("utf8").trim() === "true" || (await docker(["start", name(id)])).exitCode === 0;
		},
		async network(id) {
			return (await dockerMust(["inspect", "-f", "{{.HostConfig.NetworkMode}}", name(id)])) === "none" ? "off" : "on";
		},
		async exec(id, argv, options) {
			// `-e NAME` passes a value of the environment without putting it in the arguments. The fixed variables come
			// after it and win.
			const own = Object.keys(options.env).filter((k) => !(k in DOCKER_ENV));
			const r = await docker(
				["exec", ...(options.input ? ["-i"] : []), "-w", options.cwd, ...own.flatMap((k) => ["-e", k]), ...envArgs, name(id), ...argv],
				options.env,
				options.input,
			);
			return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
		},
		async readFile(id, path) {
			const r = await docker(["exec", name(id), "cat", path]);
			if (r.exitCode === 0) return r.stdout;
			if (/^cat: .*: no such file or directory/im.test(r.stderr)) return undefined;
			throw new Error(`Cannot read ${path} in the Sandbox: ${r.stderr.trim()}`);
		},
		async writeFile(id, path, bytes) {
			await mkdir(hostTmp, { recursive: true });
			const host = await mkdtemp(join(hostTmp, "open-ship-bundle-"));
			try {
				await writeFile(join(host, "data"), bytes);
				await dockerMust(["cp", join(host, "data"), `${name(id)}:${path}`]);
			} finally {
				await rm(host, { recursive: true, force: true });
			}
		},
		async destroy(id) {
			const r = await docker(["rm", "-f", name(id)]);
			if (r.exitCode !== 0 && !/no such container/i.test(r.stderr)) throw new Error(`docker rm failed: ${r.stderr.trim()}`);
		},
		layout: async () => layout,
		/** The pi-env daemon talks over the stdio of `docker exec -i`. */
		target: (id, where, environment) => ({
			kind: "daemon",
			id: `sandbox:docker:${id}`,
			cwd: where.workspace,
			env: { ...environment.env, ...DOCKER_ENV },
			command: command(["exec", "-i", "-w", where.workspace, name(id), where.daemon]),
		}),
	};
}

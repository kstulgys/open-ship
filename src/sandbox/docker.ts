// The docker Sandbox backend: one container for each Steward round, with resource limits. Network egress is on unless the
// Sandbox environment turns it off. The container gets no Forge token, and only the Instance variables that its
// environment names. A container of a `network: off` environment runs with no network, and the Sandbox lifecycle reads
// the network mode of the container back.
import { accessSync, constants, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Raw, Validator } from "../instance-config/validator.ts";
import {
	DAEMON_PATH,
	READY_FILE,
	type SandboxBackendDefinition,
	type SandboxDriver,
	type SandboxLayout,
	type StartsFrom,
	shellQuote,
	spawnCollect,
	WORKSPACE,
} from "./sandbox-parts.ts";

/** The settings of the `docker` backend. */
export interface DockerSettings {
	/** Docker memory limit, as `docker run --memory` takes it (for example `4g`). */
	readonly memory: string | undefined;
	/** Docker CPU limit, as `docker run --cpus` takes it. */
	readonly cpus: number | undefined;
	/** The Docker daemon on another host; `undefined` for the daemon that the Instance environment names. */
	readonly host: RemoteDockerHost | undefined;
}

/**
 * A Docker daemon on another host (ADR 0006). Only the Instance's own docker commands get these settings: the TLS
 * files and the SSH key never enter a Sandbox.
 */
export interface RemoteDockerHost {
	/** An `ssh://`, `tcp://` or `unix://` URL, as `DOCKER_HOST` takes it. */
	readonly url: string;
	/** For `tcp://`: the absolute path of the folder with ca.pem, cert.pem and key.pem. TLS is required. */
	readonly certDir: string | undefined;
	/** For `ssh://`: the absolute path of the private key. `undefined`: the default keys of the ssh client. */
	readonly sshKeyFile: string | undefined;
}

/** The variables that the Instance gives its own docker commands to reach the daemon. No Sandbox environment may name them. */
export const DOCKER_SETTING_NAMES = ["DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_CONTEXT", "DOCKER_CONFIG"] as const;

/** The image of a Sandbox environment that names none. */
export const DEFAULT_SANDBOX_IMAGE = "node:22-bookworm";

/** What a Sandbox environment starts from on the docker backend, and on the local backend, which ignores it: an image. */
export const IMAGE_START: StartsFrom = {
	key: "image",
	default: DEFAULT_SANDBOX_IMAGE,
	refusal: "on the docker backend a Sandbox environment names an image",
	shows: (from) => `image ${from}`,
};

/** The keys of `sandbox` that set the size of each container. */
const SIZE_KEYS = ["memory", "cpus"];

export const dockerDefinition: SandboxBackendDefinition<"docker"> = {
	name: "docker",
	read: (v, sandbox, baseDir) => ({ backend: "docker", docker: { ...readDockerSize(v, sandbox), host: readDockerHost(v, sandbox, baseDir) } }),
	// `sandbox.image` is the image of the default Sandbox environment.
	ownedKeys: ["image", ...SIZE_KEYS, "docker_host", "docker_cert_dir", "docker_ssh_key_file"],
	acceptedKeys: [],
	refusal(key, other) {
		if (key === IMAGE_START.key) return other.startsFrom.refusal;
		if (SIZE_KEYS.includes(key) && other.sizedBy !== undefined) return `on the ${other.name} backend ${other.sizedBy}`;
		return undefined;
	},
	// The docker backend gives these to its own docker commands; a remote Docker host makes them reach the TLS files.
	secretNames: () => DOCKER_SETTING_NAMES.map((name) => [name, "the Docker daemon settings of the Instance"] as const),
	startsFrom: IMAGE_START,
	sizedBy: undefined,
	readsSize: undefined,
	where: (settings) => settings.docker.host?.url,
	warnings: () => [],
	driver: (settings, dataDir) => dockerDriver(settings.docker, dataDir),
};

/** `sandbox.memory` and `sandbox.cpus`: the limits of each container. The local backend checks them too, and ignores them. */
export function readDockerSize(v: Validator, sandbox: Raw): Pick<DockerSettings, "memory" | "cpus"> {
	const cpus = sandbox.cpus;
	if (cpus !== undefined && (typeof cpus !== "number" || !(cpus > 0))) v.fail("sandbox.cpus", "must be a number above 0");
	return {
		memory: v.optionalString("sandbox.memory", sandbox.memory),
		cpus: typeof cpus === "number" && cpus > 0 ? cpus : undefined,
	};
}

/**
 * `sandbox.docker_host` and its keys. A `tcp://` host needs `docker_cert_dir`, because the Instance reaches a remote
 * daemon only over TLS. An `ssh://` host can name `docker_ssh_key_file`. Paths are relative to the config file.
 */
function readDockerHost(v: Validator, sandbox: Raw, baseDir: string): RemoteDockerHost | undefined {
	if (["docker_host", "docker_cert_dir", "docker_ssh_key_file"].every((key) => sandbox[key] === undefined)) return undefined;
	const url = v.string("sandbox.docker_host", sandbox.docker_host);
	if (url === undefined) return undefined;
	const scheme = /^(ssh|tcp|unix):\/\//.exec(url)?.[1];
	if (!scheme || !URL.canParse(url)) return v.fail("sandbox.docker_host", "must be an ssh://, tcp:// or unix:// URL");
	if (scheme !== "tcp" && sandbox.docker_cert_dir !== undefined) v.fail("sandbox.docker_cert_dir", "applies only to a tcp:// docker_host");
	if (scheme !== "ssh" && sandbox.docker_ssh_key_file !== undefined) {
		v.fail("sandbox.docker_ssh_key_file", "applies only to an ssh:// docker_host");
	}
	let certDir: string | undefined;
	if (scheme === "tcp") {
		if (sandbox.docker_cert_dir === undefined) {
			return v.fail("sandbox.docker_cert_dir", "is required with a tcp:// docker_host; the Instance reaches a remote Docker daemon only over TLS");
		}
		const dir = v.string("sandbox.docker_cert_dir", sandbox.docker_cert_dir);
		if (dir === undefined) return undefined;
		certDir = resolve(baseDir, dir);
		const missing = ["ca.pem", "cert.pem", "key.pem"].filter((name) => !readable(join(certDir!, name)));
		if (missing.length > 0) return v.fail("sandbox.docker_cert_dir", `needs ca.pem, cert.pem and key.pem; cannot read ${missing.join(", ")}`);
	}
	let sshKeyFile: string | undefined;
	if (scheme === "ssh" && sandbox.docker_ssh_key_file !== undefined) {
		const file = v.string("sandbox.docker_ssh_key_file", sandbox.docker_ssh_key_file);
		if (file === undefined) return undefined;
		sshKeyFile = resolve(baseDir, file);
		try {
			readFileSync(sshKeyFile);
		} catch (error) {
			return v.fail("sandbox.docker_ssh_key_file", `cannot read the file: ${(error as Error).message}`);
		}
	}
	return { url, certDir, sshKeyFile };
}

function readable(path: string): boolean {
	try {
		readFileSync(path);
		return true;
	} catch {
		return false;
	}
}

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
export function dockerDriver(settings: DockerSettings, dataDir: string): SandboxDriver {
	const hostTmp = join(dataDir, "tmp");
	const { docker, dockerMust, command } = dockerClient(settings.host, dataDir);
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
				environment.from ?? DEFAULT_SANDBOX_IMAGE,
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

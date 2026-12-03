// The parts that every Sandbox backend uses: the Sandbox types, the Sandbox driver interface, the backend definition
// interface, the paths in a Sandbox, the git work on a workspace, and shell quoting. The backends import them from here,
// so no backend imports the Sandbox module that chooses the backend.
import { spawn } from "node:child_process";
import type { Clock } from "../durable/durable.ts";
import type {
	SandboxBackendName,
	SandboxBackendSettingsByName,
	SandboxEnvironment,
	SandboxNetwork,
	SandboxSettings,
	SandboxSettingsOf,
} from "../instance-config/instance-config.ts";
import { isRaw, type Raw, type Validator } from "../instance-config/validator.ts";
import type { SandboxSize } from "../repo-config/repo-config.ts";

/** The workspace of a container or E2B Sandbox: the checkout of the pull request branch. */
export const WORKSPACE = "/workspace";
/** Where a backend puts the pi-env daemon in a container or E2B Sandbox. */
export const DAEMON_PATH = "/usr/local/bin/pi-env";
/** A file that `create` writes last, so a half-made Sandbox is never taken for a ready one. */
export const READY_FILE = "/.open-ship-ready";
/** The largest piece of a byte stream that a remote backend sends in one request or exec frame: 1 MiB. */
export const INPUT_CHUNK = 1024 * 1024;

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
	/** The Sandbox environment, with its values. The Sandbox keeps its name, never its values. */
	readonly environment: SandboxEnvironment;
	/** The Sandbox size to ask for. Only the `remote` backend reads it; `undefined` sends no size. */
	readonly size?: SandboxRequestSize;
}

/**
 * A Sandbox size in a create request: the one that the Repo config asks for, or `small` for the merge of
 * `update_branch: behind`, which runs only git. A Repo config cannot select `small`.
 */
export type SandboxRequestSize = SandboxSize | "small";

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
	/**
	 * The Sandbox with this id, if it exists and is ready, with the commands of `environment`. The caller gives the
	 * environment: a backend never finds it by the name that the Sandbox keeps.
	 */
	open(id: string, environment: SandboxEnvironment): Promise<Sandbox | undefined>;
	/**
	 * Remove the Sandbox with this id and everything in it, also when it is half-made. It does nothing when the Sandbox
	 * does not exist. It needs no Sandbox environment, so it works after a restart, when the Instance cannot read the
	 * Repo config that defined the environment.
	 */
	destroy(id: string): Promise<void>;
	/**
	 * Start one Sandbox of `environment` with no code, run `git --version` in it and remove it. Returns what git printed;
	 * throws with the error when the backend cannot do this (`check-config`).
	 */
	check(environment: SandboxEnvironment): Promise<string>;
}

/** Where things are in one Sandbox. `home` exists once the Sandbox has started; `create` makes the other folders. */
export interface SandboxLayout {
	readonly home: string;
	/** The checkout of the pull request branch. */
	readonly workspace: string;
	/** Where the pi-env daemon goes, when the coding tools reach the Sandbox through it. */
	readonly daemon: string;
	readonly tmp: string;
	/** A file that `create` writes last, with the name of the Sandbox environment. Only its presence counts. */
	readonly ready: string;
}

export interface SandboxExecOptions {
	readonly cwd: string;
	/** The variables of the Sandbox environment. The fixed variables of the driver win over a variable of the same name. */
	readonly env: Readonly<Record<string, string>>;
	/** Bytes for the standard input of the program. */
	readonly input?: Uint8Array;
}

/** What the lifecycle tells a driver about the Sandbox that `start` makes. */
export interface SandboxStartOptions {
	/** The Sandbox size to ask for; `undefined` asks for none. Only the remote driver reads it. */
	readonly size?: SandboxRequestSize;
	/**
	 * True for the Sandbox of the backend check (`check-config`). A driver that waits and tries again when the platform
	 * is busy throws at once instead, so `check-config` shows the error.
	 */
	readonly check?: boolean;
}

/**
 * What one Sandbox backend can do on its platform. The Sandbox lifecycle (lifecycle.ts) writes `create`, `open`,
 * `destroy` and `check` once over these calls, so a new Sandbox backend writes only these calls for its platform.
 */
export interface SandboxDriver {
	readonly kind: SandboxSettings["backend"];
	/**
	 * Whether the backend can turn the network off. When it can, the lifecycle reads the network back for each Sandbox
	 * of an environment with `network: off`. False only for local.
	 */
	readonly enforcesNetwork: boolean;
	/**
	 * Make the Sandbox `id`, with the network of `environment` applied before any command runs. Retries and
	 * keep-alives stay in the driver.
	 */
	start(id: string, environment: SandboxEnvironment, options?: SandboxStartOptions): Promise<void>;
	/**
	 * Whether a Sandbox with this id exists, ready or half-made. It can do more than answer, so that the Sandbox it finds
	 * is ready for commands: docker starts a stopped container again, and e2b connects to the E2B Sandbox and extends
	 * its timeout.
	 */
	find(id: string): Promise<boolean>;
	/** The network that the platform reports for the Sandbox. */
	network(id: string): Promise<SandboxNetwork>;
	/** Run a program with no shell. */
	exec(id: string, argv: readonly string[], options: SandboxExecOptions): Promise<RunResult>;
	/** The bytes of a file in the Sandbox; `undefined` when the file does not exist. */
	readFile(id: string, path: string): Promise<Uint8Array | undefined>;
	writeFile(id: string, path: string, bytes: Uint8Array): Promise<void>;
	/** Remove the Sandbox and close the transport of the coding tools. A Sandbox that does not exist is no error. */
	destroy(id: string): Promise<void>;
	layout(id: string): Promise<SandboxLayout>;
	/**
	 * How the coding tools reach the Sandbox. Its `env` is the variables of `environment` and the fixed variables, which win.
	 * It cannot wait, so it reads what an earlier call of this driver kept: call it only after `layout` and after
	 * `start` or `find` for the same Sandbox. The remote and sprites drivers start the bridge socket in `layout`, and
	 * the e2b driver connects in `start` or `find`.
	 */
	target(id: string, layout: SandboxLayout, environment: SandboxEnvironment): ExecTarget;
}

/**
 * What one Sandbox backend knows about the Instance config. It sits next to the Sandbox driver of the backend. The
 * Instance config reader, `check-config`, the Instance wiring and the Sandbox factory find a backend only through the
 * list of definitions (backends.ts), so a new Sandbox backend is one file and one entry in that list.
 */
export interface SandboxBackendDefinition<B extends SandboxBackendName> {
	readonly name: B;
	/**
	 * Read the keys of the raw `sandbox` mapping that belong to the backend, with `v`. A path in a key starts at
	 * `baseDir`, the folder of the config file. `undefined` when a key is refused.
	 */
	readonly read: (v: Validator, sandbox: Raw, baseDir: string) => SandboxBackendSettingsByName[B] | undefined;
	/**
	 * The keys of `sandbox` that only this backend reads. The Instance config reader refuses each one on every other
	 * backend that does not accept it, with "applies only to the <name> backend" and the end that `refusal` gives.
	 */
	readonly ownedKeys: readonly string[];
	/** The owned keys of other backends that this backend accepts. */
	readonly acceptedKeys: readonly string[];
	/**
	 * The end of the refusal of the owned `key` on the backend `other`, after "applies only to the <name> backend; ".
	 * `undefined` when the refusal has no end.
	 */
	readonly refusal: (key: string, other: Pick<AnySandboxBackendDefinition, "name" | "startsFrom" | "sizedBy">) => string | undefined;
	/**
	 * The variables that hold the backend's own secrets or daemon settings, with what each one holds, from the raw
	 * `sandbox` mapping. The Instance config reader adds them to the Instance secrets on every backend, so no Sandbox
	 * environment may name them.
	 */
	readonly secretNames: (sandbox: Raw) => readonly (readonly [name: string, what: string])[];
	/** What a Sandbox environment starts from on the backend. */
	readonly startsFrom: StartsFrom;
	/**
	 * What sets the size of a Sandbox when the backend refuses `sandbox.memory` and `sandbox.cpus`: the end of the
	 * refusal. `undefined` when the backend reads them or accepts them.
	 */
	readonly sizedBy: string | undefined;
	/**
	 * What the backend does with the Sandbox size that a Repo config asks for (`steward.sandbox_size`), as the size line
	 * of `check-config` says it after "the <name> backend". `undefined` when the backend does not read the size.
	 */
	readonly readsSize: string | undefined;
	/** The host or service that the backend line of `check-config` names, when there is one. */
	readonly where: (settings: SandboxSettingsOf<B>) => string | undefined;
	/** The lines that `serve` logs at boot and `check-config` prints. */
	readonly warnings: (settings: SandboxSettingsOf<B>, dataDir: string) => string[];
	/**
	 * The Sandbox driver of the backend. The Sandbox factory wraps it in the Sandbox lifecycle. The function types of
	 * this interface are properties, not methods, so the compiler refuses a definition in a place that gives it the
	 * settings of another backend.
	 */
	readonly driver: (settings: SandboxSettingsOf<B>, dataDir: string, clock?: Clock) => SandboxDriver;
}

/** The definition of each Sandbox backend, by name, each with the settings of its own backend. */
export type SandboxBackendDefinitions = { readonly [B in SandboxBackendName]: SandboxBackendDefinition<B> };

/** The definition of one Sandbox backend, not known until run time. */
export type AnySandboxBackendDefinition = SandboxBackendDefinitions[SandboxBackendName];

/** What a Sandbox environment starts from on one backend. */
export interface StartsFrom {
	/** The key of a Sandbox environment that the backend reads into `from`; `undefined` when it reads none. */
	readonly key: string | undefined;
	/** The value of `from` when an environment does not set the key. */
	readonly default: string | undefined;
	/** What the backend uses instead of a start-from key that it does not read: the end of the refusal of that key. */
	readonly refusal: string;
	/** What `check-config` shows as the start of an environment with this `from`. */
	shows(from: string | undefined): string;
}

/**
 * The variable that `sandbox.<block>.<key>` names, or `fallback` when it names none, with `what` it holds: the secret
 * name of a backend whose keys are one block. The config can name the variable on any backend, so it comes from the
 * raw config with no check. The `read` of the backend checks it on its own backend.
 */
export function blockSecretName(sandbox: Raw, block: string, key: string, fallback: string, what: string): [name: string, what: string][] {
	const keys = sandbox[block];
	const name = (isRaw(keys) ? keys[key] : undefined) ?? fallback;
	return typeof name === "string" && name !== "" ? [[name, what]] : [];
}

const GIT_NAME = "Open Ship Steward";
const GIT_EMAIL = "open-ship-steward@users.noreply.github.com";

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

/**
 * Fill an empty workspace from a bundle: turn off the background maintenance of git, fetch the bundle, check out the
 * branch, and set the commit identity.
 */
export async function checkout(run: (argv: readonly string[]) => Promise<RunResult>, bundlePath: string, spec: SandboxSpec) {
	for (const argv of [
		["git", "init", "-q"],
		// After a fetch, git can start a repack in the background. A repack that runs while a merge writes objects makes
		// the merge fail. Each workspace lives for one round, so it needs no maintenance.
		["git", "config", "maintenance.auto", "false"],
		["git", "config", "gc.auto", "0"],
		["git", "fetch", "-q", "--no-tags", bundlePath, "+refs/open-ship/*:refs/open-ship/*"],
		["git", "checkout", "-q", "-B", spec.branch, spec.sha],
		["git", "config", "user.name", GIT_NAME],
		["git", "config", "user.email", GIT_EMAIL],
	]) {
		const result = await run(argv);
		if (result.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in the Sandbox: ${result.stderr.trim()}`);
	}
}

/** `value` as one word for a POSIX shell, in single quotes. */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Run a program on the Instance host with exactly `env`, and collect its output. */
export function spawnCollect(
	command: string,
	argv: readonly string[],
	options: { cwd?: string; env: Record<string, string>; input?: Uint8Array },
): Promise<{ exitCode: number; stdout: Buffer; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, argv, {
			cwd: options.cwd,
			env: options.env as NodeJS.ProcessEnv,
			stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout!.on("data", (c: Buffer) => out.push(c));
		child.stderr!.on("data", (c: Buffer) => err.push(c));
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ exitCode: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }),
		);
		if (options.input) {
			child.stdin?.on("error", () => undefined);
			child.stdin?.end(options.input);
		}
	});
}

/** The pi-env daemon build for a machine, from what `uname -m` prints on it. */
export function daemonArch(machine: string): "x64" | "arm64" {
	return machine === "aarch64" || machine === "arm64" ? "arm64" : "x64";
}

// ---------------------------------------------------------------------------------------------------------------
// Home-folder Sandboxes: the sprites and remote backends. Every command runs as the Sandbox's own user, so Open Ship
// keeps all its files in that user's home folder. One probe of the Sandbox's own $HOME and $PATH finds the layout.

/** The command that prints the home folder and PATH of a home-folder Sandbox. The remote protocol doc names it. */
const HOME_PROBE: readonly string[] = ["sh", "-c", 'printf "%s\\n%s\\n" "$HOME" "$PATH"'];

/**
 * Where things are in a home-folder Sandbox, and the fixed variables of each command: the Sandbox's own PATH and home.
 * `run` runs `HOME_PROBE` with the Sandbox's own variables. `name` names the Sandbox in an error.
 */
export async function probeHome(
	name: string,
	run: (argv: readonly string[]) => Promise<RunResult>,
): Promise<{ layout: SandboxLayout; fixed: Readonly<Record<string, string>> }> {
	const r = await run(HOME_PROBE);
	if (r.exitCode !== 0) throw new Error(`${name} did not answer: ${r.stderr.trim()}`);
	const [home = "", path = ""] = r.stdout.split("\n");
	if (!home.startsWith("/")) throw new Error(`${name} has no home folder`);
	const own = `${home}/.open-ship`;
	return {
		layout: { home, workspace: `${home}/workspace`, daemon: `${own}/pi-env`, tmp: `${own}/tmp`, ready: `${own}/ready` },
		fixed: { PATH: path, HOME: home, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0" },
	};
}

// The parts that every Sandbox backend uses: the Sandbox types, the paths in a Sandbox, the Sandbox environment of a
// Sandbox, the git work on a workspace, and shell quoting. The backends import them from here, so no backend imports
// the Sandbox module that chooses the backend.
import type { SandboxEnvironment, SandboxSettings } from "../instance-config/instance-config.ts";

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

/** `value` as one word for a POSIX shell, in single quotes. */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** The pi-env daemon build for a machine, from what `uname -m` prints on it. */
export function daemonArch(machine: string): "x64" | "arm64" {
	return machine === "aarch64" || machine === "arm64" ? "arm64" : "x64";
}

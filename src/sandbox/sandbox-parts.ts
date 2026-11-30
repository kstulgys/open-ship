// The parts that every Sandbox backend uses: the Sandbox types, the paths in a Sandbox, the Sandbox environment of a
// Sandbox, the git work on a workspace, and shell quoting. The backends import them from here, so no backend imports
// the Sandbox module that chooses the backend.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { packagedDaemon } from "@earendil-works/pi-env";
import type { SandboxEnvironment, SandboxSettings } from "../instance-config/instance-config.ts";
import type { RepoSandbox, SandboxSize } from "../repo-config/repo-config.ts";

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
	/** The Sandbox with this id, if it exists and is ready. */
	open(id: string): Promise<Sandbox | undefined>;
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

const GIT_NAME = "Open Ship Steward";
const GIT_EMAIL = "open-ship-steward@users.noreply.github.com";

/**
 * The start of the name of a Sandbox environment that a Repo config defines (`steward.sandbox`). The name of an
 * environment in the Instance config cannot have a dot, so the two never clash.
 */
export const REPO_ENVIRONMENT_PREFIX = "repo.";

/**
 * The Sandbox environment that `steward.sandbox` of the Repo config on `baseRef` defines. It has the image and the
 * template of the default environment, and the values of its secrets come from `sandbox.repo_secrets`. Each round of
 * the same Repo and base branch gets the same name, so a Sandbox finds its environment again by name.
 */
export function repoEnvironment(
	settings: Pick<SandboxSettings, "environments" | "defaultEnvironment" | "repoSecrets">,
	repo: string,
	baseRef: string,
	sandbox: RepoSandbox,
): SandboxEnvironment {
	const base = mustEnvironment(settings, settings.defaultEnvironment);
	const env: Record<string, string> = {};
	for (const name of sandbox.secrets) {
		const value = settings.repoSecrets[name];
		if (value === undefined) throw new Error(`The Instance config allows no Sandbox secret named ${name}`);
		env[name] = value;
	}
	const hash = createHash("sha256").update(`${repo}@${baseRef}`).digest("hex").slice(0, 16);
	return { name: `${REPO_ENVIRONMENT_PREFIX}${hash}`, image: base.image, template: base.template, setup: sandbox.setup, env, network: sandbox.network };
}

/**
 * The environment that `name` names. A Sandbox from before environments existed has no name: it gets the default.
 * `undefined` for a Repo environment that this process did not define after a restart, so its Sandbox does not open.
 * The Steward defines it again from the Repo config on the base branch before it opens the Sandbox.
 */
export function environmentOf(
	settings: Pick<SandboxSettings, "environments" | "defaultEnvironment">,
	name: string | undefined,
): SandboxEnvironment | undefined {
	return settings.environments.get(name || settings.defaultEnvironment);
}

export function mustEnvironment(settings: Pick<SandboxSettings, "environments" | "defaultEnvironment">, name: string): SandboxEnvironment {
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

/** The pi-env daemon build for a machine, from what `uname -m` prints on it. */
export function daemonArch(machine: string): "x64" | "arm64" {
	return machine === "aarch64" || machine === "arm64" ? "arm64" : "x64";
}

// ---------------------------------------------------------------------------------------------------------------
// Home-folder Sandboxes: the sprites and remote backends. Every command runs as the Sandbox's own user, so Open Ship
// keeps all its files in that user's home folder. The backends differ only in how they run a command and write a file.

/** The folder in the Sandbox's home folder where Open Ship keeps its own files. */
export const OWN_FOLDER = ".open-ship";

/** Where things are in one home-folder Sandbox. */
export interface HomeLayout {
	readonly home: string;
	/** The fixed variables of each command: the Sandbox's own PATH and home. They win over the variables of the Sandbox environment. */
	readonly env: Readonly<Record<string, string>>;
	readonly workspace: string;
	readonly daemon: string;
	readonly tmp: string;
	/** A file that `create` writes last, with the name of the Sandbox environment, so a half-made Sandbox is never taken for a ready one. */
	readonly ready: string;
}

export function homeLayout(home: string, path: string): HomeLayout {
	const own = `${home}/${OWN_FOLDER}`;
	return {
		home,
		env: { PATH: path, HOME: home, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0" },
		workspace: `${home}/workspace`,
		daemon: `${own}/pi-env`,
		tmp: `${own}/tmp`,
		ready: `${own}/ready`,
	};
}

/**
 * Where things are in a home-folder Sandbox, from one command that prints the Sandbox's own home folder and PATH, and
 * the Sandbox environment that its ready file names. `readyFor` is `undefined` when the Sandbox has no ready file: it
 * is half-made. `exec` runs a program with no variables of the Sandbox environment. `readReady` reads the ready file;
 * without it, the same command also prints the ready file. `what` names the Sandbox in errors, such as `Sprite x`.
 */
export async function discoverHome(
	what: string,
	exec: (argv: readonly string[]) => Promise<RunResult>,
	readReady?: (path: string) => Promise<string | undefined>,
): Promise<{ layout: HomeLayout; readyFor: string | undefined }> {
	const probe = 'printf "%s\\n%s\\n" "$HOME" "$PATH"';
	const script = readReady ? probe : `${probe}; f="$HOME/${OWN_FOLDER}/ready"; if [ -f "$f" ]; then echo ready; cat "$f"; fi`;
	const r = await exec(["sh", "-c", script]);
	if (r.exitCode !== 0) throw new Error(`The ${what} did not answer: ${r.stderr.trim()}`);
	const [home = "", path = "", ready, ...environment] = r.stdout.split("\n");
	if (!home.startsWith("/")) throw new Error(`The ${what} has no home folder`);
	const layout = homeLayout(home, path);
	if (readReady) return { layout, readyFor: (await readReady(layout.ready))?.trim() };
	return { layout, readyFor: ready === "ready" ? environment.join("\n").trim() : undefined };
}

/** How a backend reaches one home-folder Sandbox. */
export interface HomeSandboxAccess {
	/** Run a program (no shell) in `cwd`, with the variables of the Sandbox environment. */
	run(argv: readonly string[], cwd: string): Promise<RunResult>;
	readBytes(path: string): Promise<Uint8Array>;
	writeBytes(path: string, bytes: Uint8Array): Promise<void>;
}

/**
 * Fill a new home-folder Sandbox: make the folders, put the pi-env daemon in, check out the bundle of `spec`, and write
 * the ready file last. `what` names the Sandbox in errors, such as `Sprite`.
 */
export async function provisionHome(
	access: HomeSandboxAccess,
	layout: HomeLayout,
	spec: SandboxSpec,
	environment: SandboxEnvironment,
	what: string,
): Promise<void> {
	const must = async (argv: readonly string[]): Promise<string> => {
		const r = await access.run(argv, layout.home);
		if (r.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in the ${what}: ${(r.stderr || r.stdout).trim()}`);
		return r.stdout.trim();
	};
	await must(["mkdir", "-p", layout.workspace, layout.tmp]);
	const arch = daemonArch(await must(["uname", "-m"]));
	await access.writeBytes(layout.daemon, await readFile(packagedDaemon({ platform: "linux", arch })));
	await must(["chmod", "755", layout.daemon]);
	const bundle = `${layout.tmp}/open-ship-import.bundle`;
	await access.writeBytes(bundle, spec.bundle);
	await checkout((argv) => access.run(argv, layout.workspace), bundle, spec);
	await must(["rm", "-f", bundle]);
	await access.writeBytes(layout.ready, Buffer.from(`${environment.name}\n`));
}

/**
 * The Sandbox of a home-folder backend: the coding tools reach a pi-env daemon through `command`, and the git work runs
 * over `access` in the workspace. `backend` goes in the id of the exec target, such as `sandbox:sprites:<id>`.
 */
export function homeSandbox(parts: {
	backend: string;
	id: string;
	layout: HomeLayout;
	environment: SandboxEnvironment;
	access: HomeSandboxAccess;
	command: readonly string[];
	dispose(): Promise<void>;
}): Sandbox {
	const { layout, access } = parts;
	return sandboxOf({
		id: parts.id,
		target: {
			kind: "daemon",
			id: `sandbox:${parts.backend}:${parts.id}`,
			cwd: layout.workspace,
			env: { ...parts.environment.env, ...layout.env },
			command: parts.command,
		},
		environment: parts.environment,
		run: (argv) => access.run(argv, layout.workspace),
		readBytes: access.readBytes,
		writeBytes: access.writeBytes,
		tmp: layout.tmp,
		dispose: parts.dispose,
	});
}

// The round workspace holds the Sandbox and the host mirror of one Steward round. It also serves the merge that
// `steward.update_branch: behind` makes with no model call. The host mirror is a bare git repository on the Instance
// host, one for each Sandbox id.
//
// The module holds the checks of ADR 0003. It takes the commits out of the Sandbox as a git bundle. It checks them in
// the host mirror, because the Instance does not trust what the Sandbox says. It gets only the branch export of the
// Forge. It cannot push, comment or change labels. The Steward pushes only what the checked import gives.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Forge, RepoRef } from "../forge/forge.ts";
import { git, GitError, isAncestor, isFullSha } from "../git/git.ts";
import type { SandboxEnvironment } from "../instance-config/instance-config.ts";
import { hideSecrets } from "../sandbox/hide-secrets.ts";
import type { Sandbox, SandboxBackend, SandboxRequestSize } from "../sandbox/sandbox.ts";

/** A commit of a checked import, on the first-parent line of the head branch. */
export interface ImportedCommit {
	readonly sha: string;
	readonly subject: string;
	/** The commit has more than one parent. */
	readonly merge: boolean;
}

/** A file that the commits change. `added` and `removed` are `null` for a binary file. */
export interface ChangedFile {
	readonly path: string;
	readonly added: number | null;
	readonly removed: number | null;
}

/** Why the checked import refuses the commits. */
export type RefusalReason = "force-push" | "not-on-top" | "no-commit" | "markers-left";

/** The result of a checked import. */
export type CheckedImport =
	| { readonly kind: "nothing" }
	| {
			readonly kind: "commits";
			readonly newSha: string;
			readonly bundle: Uint8Array;
			/** The first-parent commits after the head commit, newest first. */
			readonly commits: readonly ImportedCommit[];
			readonly files: readonly ChangedFile[];
	  }
	| { readonly kind: "refused"; readonly reason: RefusalReason; readonly message: string };

/**
 * The result of the setup script. `none`: the Sandbox environment has no setup script. `ran` (exit code 0) and
 * `failed` (any other exit code) give the exit code, the duration in milliseconds, and the end of the output, with
 * the value of each variable of the Sandbox environment shown as `***`.
 */
export type SetupResult =
	| { readonly kind: "none" }
	| { readonly kind: "ran"; readonly exitCode: 0; readonly durationMs: number; readonly output: string }
	| { readonly kind: "failed"; readonly exitCode: number; readonly durationMs: number; readonly output: string };

/** A branch and the commit that it is at. */
export interface BranchAt {
	readonly ref: string;
	readonly sha: string;
}

export interface CheckedImportRequest {
	readonly head: BranchAt;
	/** The commit message of the changes that are not committed. */
	readonly message: string;
	/** The files with merge conflicts when the round started. Empty when the round has no conflict. */
	readonly conflictFiles: readonly string[];
}

/** The workspace of one Sandbox id, with the values of its Sandbox environment. */
export interface RoundWorkspace {
	/**
	 * Open the Sandbox. When the Sandbox is gone or the host mirror does not have the head commit, export the head branch,
	 * fill a new host mirror from it and create the Sandbox.
	 */
	make(repo: RepoRef, head: BranchAt, size?: SandboxRequestSize): Promise<void>;
	/**
	 * Run the setup script of the Sandbox environment in the Sandbox checkout. The files that it adds stay out of the
	 * commits.
	 */
	setup(): Promise<SetupResult>;
	/**
	 * Start a merge of the base branch into the head branch in the Sandbox, and return the files with conflicts. A merge
	 * that is started or done is not started again. Any other failure of the merge throws.
	 */
	merge(repo: RepoRef, head: Pick<BranchAt, "ref">, base: BranchAt): Promise<string[]>;
	/**
	 * Commit the changes in the Sandbox, take the new commits out and check them on the host. Throws when the Sandbox is
	 * gone.
	 */
	checkedImport(request: CheckedImportRequest): Promise<CheckedImport>;
}

export interface RoundWorkspaces {
	/** Give the workspace of a Sandbox id. It opens nothing: each operation of the workspace opens the Sandbox. */
	forSandbox(sandboxId: string, environment: SandboxEnvironment): RoundWorkspace;
	/**
	 * Destroy the Sandbox and remove the host mirror, also when the destroy fails. It needs no Sandbox environment, so it
	 * works after a restart also when the Repo config cannot be read. A workspace needs a Sandbox environment, so
	 * remove stays here and not on the workspace.
	 */
	remove(sandboxId: string): Promise<void>;
}

/** The end of the output of a setup script that the result keeps. */
const SETUP_OUTPUT_CHARS = 4_000;

/** A line that starts or ends a conflict, as `git grep -E` reads it. */
const CONFLICT_MARKER = "^(<{7}|>{7})( |$)";

/** The path of the host mirror of a Sandbox id, in the data folder. */
export function hostMirrorPath(dataDir: string, sandboxId: string): string {
	// Keep this path: a session that runs during an upgrade finds its host mirror.
	return join(dataDir, "steward", `${sandboxId}.git`);
}

export function createRoundWorkspaces(options: {
	readonly sandboxes: SandboxBackend;
	/** Only the branch export: the module never pushes, comments or changes labels. */
	readonly forge: Pick<Forge, "exportBranch">;
	readonly dataDir: string;
}): RoundWorkspaces {
	const { sandboxes } = options;
	const mirrorOf = (sandboxId: string) => hostMirrorPath(options.dataDir, sandboxId);

	return {
		forSandbox(sandboxId, environment) {
			const mirror = mirrorOf(sandboxId);
			const opened = async (gone = `The Sandbox ${sandboxId} is gone`): Promise<Sandbox> => {
				const sandbox = await sandboxes.open(sandboxId, environment);
				if (!sandbox) throw new Error(gone);
				return sandbox;
			};
			return {
				async make(repo, head, size) {
					const sandbox = await sandboxes.open(sandboxId, environment);
					if (sandbox && (await git(["rev-parse", "--verify", "-q", `${head.sha}^{commit}`], { cwd: mirror }).catch(() => ""))) {
						return;
					}
					const bundle = await options.forge.exportBranch(repo, head.ref, head.sha);
					await mkdir(mirror, { recursive: true });
					await git(["init", "-q", "--bare"], { cwd: mirror });
					await withFile(mirror, bundle, (file) =>
						git(["fetch", "-q", "--no-tags", file, "+refs/open-ship/*:refs/open-ship/*"], { cwd: mirror }),
					);
					await sandboxes.create({ id: sandboxId, bundle, branch: head.ref, sha: head.sha, environment, ...(size !== undefined && { size }) });
				},

				async setup() {
					const sandbox = await opened();
					const script = sandbox.environment.setup;
					if (script === undefined) return { kind: "none" };
					// Real time, so the duration is the time that the script took.
					const started = Date.now();
					const result = await sandbox.run(["sh", "-c", `exec 2>&1\n${script}`]);
					const durationMs = Date.now() - started;
					// The output can go into a public comment: hide the values before it is cut, so no part of a value stays.
					const hidden = hideSecrets(`${result.stdout}${result.stderr}`, Object.values(sandbox.environment.env)).trimEnd();
					const output = hidden.length > SETUP_OUTPUT_CHARS ? hidden.slice(-SETUP_OUTPUT_CHARS) : hidden;
					if (result.exitCode !== 0) return { kind: "failed", exitCode: result.exitCode, durationMs, output };
					const added = await sandbox.run(["git", "ls-files", "--others", "--exclude-standard", "--directory"]);
					const paths = added.stdout.split("\n").filter(Boolean);
					if (paths.length > 0) {
						await sandbox.run(["sh", "-c", 'mkdir -p .git/info && printf "%s\\n" "$@" >> .git/info/exclude', "sh", ...paths.map((p) => `/${p}`)]);
					}
					return { kind: "ran", exitCode: 0, durationMs, output };
				},

				async merge(repo, head, base) {
					const sandbox = await opened();
					const merging = (await sandbox.run(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"])).exitCode === 0;
					const merged = (await sandbox.run(["git", "merge-base", "--is-ancestor", base.sha, "HEAD"])).exitCode === 0;
					if (!merging && !merged) {
						await sandbox.fetch(await options.forge.exportBranch(repo, base.ref, base.sha));
						const message = `Merge branch '${base.ref}' into ${head.ref}`;
						// A conflict ends the merge with exit code 1. The merge stays started, and the files with conflicts stay
						// unmerged in the index. The code below lists them. When git 2.39 cannot write the index, it also ends with
						// exit code 1 and writes MERGE_HEAD. But then no file is unmerged, so that merge did not start.
						const merge = await sandbox.run(["git", "merge", "--no-ff", "--no-edit", "-m", message, base.sha]);
						const started =
							merge.exitCode === 1 &&
							(await sandbox.run(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"])).exitCode === 0 &&
							(await sandbox.run(["git", "diff", "--name-only", "--diff-filter=U"])).stdout.trim() !== "";
						// Any other failure leaves no merge, and a push without the merge would not resolve the conflict.
						if (merge.exitCode !== 0 && !started) {
							const output = (merge.stderr.trim() || merge.stdout.trim()).slice(-2000);
							throw new Error(`git merge of ${base.ref} failed in the Sandbox with exit code ${merge.exitCode}: ${output}`);
						}
					}
					const unmerged = await sandbox.run(["git", "diff", "--name-only", "--diff-filter=U"]);
					return unmerged.stdout.split("\n").filter(Boolean);
				},

				async checkedImport({ head, message, conflictFiles }) {
					const { ref: headRef, sha: headSha } = head;
					const sandbox = await opened("The Sandbox is gone. Nothing was pushed.");
					// This check in the Sandbox is not trusted. It gives the model the refusal before a commit is made.
					if (conflictFiles.length > 0) {
						const found = await sandbox.run(["git", "grep", "-l", "-E", CONFLICT_MARKER, "--", ...conflictFiles]);
						if (found.exitCode === 0) return markersLeft(found.stdout.split("\n").filter(Boolean));
					}
					await sandbox.commitAll(message);
					const bundle = await sandbox.exportCommits(headSha);
					if (!bundle) return { kind: "nothing" };

					// Check the commits on the host. The Sandbox's own answers are not trusted.
					const imported = await importBundle(mirror, bundle);
					if (imported.kind === "refused") return imported;
					const newSha = imported.sha;
					if (newSha === headSha) return { kind: "nothing" };
					if (!(await isAncestor(headSha, newSha, { cwd: mirror }))) {
						return {
							kind: "refused",
							reason: "force-push",
							message: `Refused: this push would rewrite the history of \`${headRef}\` (a force-push). Make new commits on top of ${headSha} instead.`,
						};
					}
					// Checked again on the host, because the Sandbox's own answers are not trusted.
					if (conflictFiles.length > 0) {
						const left = await markersIn(mirror, newSha, conflictFiles);
						if (left.length > 0) return markersLeft(left);
					}
					// A merge commit brings the base branch commits; only the commits on the head branch count.
					const commits = (await git(["log", "--first-parent", "--format=%H%x09%P%x09%s", `${headSha}..${newSha}`], { cwd: mirror }))
						.split("\n")
						.filter(Boolean)
						.map((line) => {
							const [sha, parents = "", subject = ""] = line.split("\t") as [string, string?, string?];
							return { sha, subject, merge: parents.split(" ").filter(Boolean).length > 1 };
						});
					const files = (await git(["diff", "--numstat", headSha, newSha], { cwd: mirror }))
						.split("\n")
						.filter(Boolean)
						.map((row) => {
							const [added = "", removed = "", path = ""] = row.split("\t");
							return { path, added: count(added), removed: count(removed) };
						});
					return { kind: "commits", newSha, bundle, commits, files };
				},
			};
		},

		async remove(sandboxId) {
			try {
				await sandboxes.destroy(sandboxId);
			} finally {
				await rm(mirrorOf(sandboxId), { recursive: true, force: true });
			}
		},
	};
}

/** A line count of `git diff --numstat`; `null` for the `-` of a binary file. */
function count(text: string): number | null {
	return /^\d+$/.test(text) ? Number(text) : null;
}

function markersLeft(files: readonly string[]): CheckedImport {
	return {
		kind: "refused",
		reason: "markers-left",
		message: `Refused: conflict markers are left in ${files.join(", ")}. Resolve each conflict and remove every marker, then call push again. Nothing was pushed.`,
	};
}

/** The files among `paths` that still hold a conflict marker at `sha`. */
async function markersIn(mirror: string, sha: string, paths: readonly string[]): Promise<string[]> {
	try {
		const out = await git(["grep", "-l", "-E", CONFLICT_MARKER, sha, "--", ...paths], { cwd: mirror });
		return out
			.split("\n")
			.filter(Boolean)
			.map((line) => line.slice(sha.length + 1));
	} catch (error) {
		if (error instanceof GitError && error.exitCode === 1) return [];
		throw error;
	}
}

/** Fetch a bundle into the host mirror and return the commit it brings as HEAD, or the refusal. */
async function importBundle(mirror: string, bundle: Uint8Array): Promise<{ kind: "sha"; sha: string } | Extract<CheckedImport, { kind: "refused" }>> {
	return withFile(mirror, bundle, async (file) => {
		let heads: string;
		try {
			heads = await git(["bundle", "list-heads", file], { cwd: mirror });
			await git(["bundle", "unbundle", file], { cwd: mirror });
		} catch {
			return { kind: "refused", reason: "not-on-top", message: "Refused: the commits are not on top of the pull request head branch." } as const;
		}
		const head = heads
			.split("\n")
			.map((line) => line.split(" "))
			.find(([, ref]) => ref === "HEAD")?.[0];
		if (!head || !isFullSha(head)) return { kind: "refused", reason: "no-commit", message: "Refused: the Sandbox gave no commit to push." } as const;
		return { kind: "sha", sha: head } as const;
	});
}

async function withFile<T>(dir: string, bytes: Uint8Array, use: (file: string) => Promise<T>): Promise<T> {
	const folder = await mkdtemp(join(dir, "tmp-"));
	const file = join(folder, "data.bundle");
	try {
		await writeFile(file, bytes);
		return await use(file);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

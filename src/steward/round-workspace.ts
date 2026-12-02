// The round workspace: the Sandbox and the host mirror of one Steward round, or of the merge that
// `steward.update_branch: behind` makes with no model call. The host mirror is a bare git repository on the Instance
// host for each Sandbox id.
//
// The module holds the checks of ADR 0003. It takes the commits out of the Sandbox as a git bundle and checks them in
// the host mirror, because the Instance does not trust what the Sandbox says. It gets only the branch export of the
// Forge: it cannot push, comment or change labels. The Steward pushes only what the checked import gives.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Forge, RepoRef } from "../forge/forge.ts";
import { git, GitError, isAncestor, isFullSha } from "../git/git.ts";
import type { SandboxEnvironment } from "../instance-config/instance-config.ts";
import type { SandboxBackend, SandboxRequestSize } from "../sandbox/sandbox.ts";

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

export interface CheckedImportRequest {
	readonly headRef: string;
	readonly headSha: string;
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
	make(repo: RepoRef, head: { readonly ref: string; readonly sha: string }, size?: SandboxRequestSize): Promise<void>;
	/**
	 * Commit the changes in the Sandbox, take the new commits out and check them on the host. Throws when the Sandbox is
	 * gone.
	 */
	checkedImport(request: CheckedImportRequest): Promise<CheckedImport>;
}

export interface RoundWorkspaces {
	open(sandboxId: string, environment: SandboxEnvironment): RoundWorkspace;
	/**
	 * Destroy the Sandbox and remove the host mirror, also when the destroy fails. It needs no Sandbox environment, so it
	 * works after a restart also when the Repo config cannot be read.
	 */
	remove(sandboxId: string): Promise<void>;
}

/** A line that starts or ends a conflict, as `git grep -E` reads it. */
const CONFLICT_MARKER = "^(<{7}|>{7})( |$)";

export function createRoundWorkspaces(options: {
	readonly sandboxes: SandboxBackend;
	/** Only the branch export: the module never pushes, comments or changes labels. */
	readonly forge: Pick<Forge, "exportBranch">;
	readonly dataDir: string;
}): RoundWorkspaces {
	const { sandboxes } = options;
	// Keep this path: a session that runs during an upgrade finds its host mirror.
	const mirrorOf = (sandboxId: string) => join(options.dataDir, "steward", `${sandboxId}.git`);

	return {
		open(sandboxId, environment) {
			const mirror = mirrorOf(sandboxId);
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

				async checkedImport({ headRef, headSha, message, conflictFiles }) {
					const sandbox = await sandboxes.open(sandboxId, environment);
					if (!sandbox) throw new Error("The Sandbox is gone. Nothing was pushed.");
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

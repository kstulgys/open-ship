// Review instructions: REVIEW.md and the agent instruction files (AGENTS.md, CLAUDE.md) that a Review follows. They are
// read from the base branch, at the root and in the parent folders of changed files, so a pull request cannot change
// the instructions of its own Review. A line in the root REVIEW.md that holds only `@<path>` includes the file at that
// path from the Repo root, also from the base branch.
import type { Forge, RepoRef } from "../forge/forge.ts";
import { changedFiles } from "./diff.ts";

export const INSTRUCTION_FILES = ["REVIEW.md", "AGENTS.md", "CLAUDE.md"] as const;

/**
 * Folder names whose instruction files a Review leaves out, in that folder and below it: test, fixture, example,
 * generated and vendored code. A name matches the whole folder name, at any depth, in any case. The root files and the
 * files that the root REVIEW.md includes are never left out.
 */
export const EXCLUDED_FOLDERS: ReadonlySet<string> = new Set([
	"test",
	"tests",
	"__tests__",
	"testdata",
	"fixtures",
	"__fixtures__",
	"golden",
	"corpus",
	"snapshots",
	"__snapshots__",
	"example",
	"examples",
	"sample",
	"samples",
	"demo",
	"demos",
	"generated",
	"vendor",
	"third_party",
	"third-party",
	"thirdparty",
	"node_modules",
	"bower_components",
	"external",
	"extern",
	"deps",
	"godeps",
	"pods",
	"carthage",
	"site-packages",
	"contrib",
]);

/** True when a folder of the path has an excluded name. */
function inExcludedFolder(folder: string): boolean {
	return folder.split("/").some((name) => EXCLUDED_FOLDERS.has(name.toLowerCase()));
}

/** The one REVIEW.md whose `@<path>` lines include other files. */
const ROOT_REVIEW = "REVIEW.md";

export interface InstructionLimits {
	/** Characters read from one file. */
	readonly fileChars: number;
	/** Characters read from all files together. */
	readonly totalChars: number;
	/** Folders searched for instruction files, the root first. */
	readonly folders: number;
	/** Files that the root REVIEW.md includes. */
	readonly includes: number;
}

export const INSTRUCTION_LIMITS: InstructionLimits = { fileChars: 20_000, totalChars: 60_000, folders: 30, includes: 8 };

/** An instruction file; `includedFrom` names the file whose `@<path>` line included it. */
export type InstructionFile = { path: string; text: string; includedFrom?: string };

/** The paths that the lines `@<path>` of a REVIEW.md include, in order, each one once. */
export function includedPaths(text: string): string[] {
	const paths: string[] = [];
	for (const line of text.split("\n")) {
		const match = /^@(\S+)$/.exec(line.trim());
		if (!match) continue;
		const path = match[1]!.replace(/^(\.\/|\/)+/, "");
		if (path !== "" && !paths.includes(path)) paths.push(path);
	}
	return paths;
}

/** The instruction files a Review follows, and a note for each one that a size limit cut. */
export type ReviewInstructions = { files: InstructionFile[]; notes: string[] };

/**
 * The root (`""`) and every parent folder of the changed files that is not in an excluded folder, the root first, then
 * by depth and name.
 */
export function instructionFolders(diff: string): string[] {
	const folders = new Set<string>([""]);
	for (const path of changedFiles(diff)) {
		const parts = path.split("/").slice(0, -1);
		for (let i = 1; i <= parts.length; i++) {
			const folder = parts.slice(0, i).join("/");
			if (inExcludedFolder(folder)) break;
			folders.add(folder);
		}
	}
	const depth = (folder: string) => (folder === "" ? 0 : folder.split("/").length);
	return [...folders].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
}

function count(n: number): string {
	return n.toLocaleString("en-US");
}

function fileLimit(limits: InstructionLimits): string {
	return `the limit of ${count(limits.fileChars)} characters for one file`;
}

function totalLimit(limits: InstructionLimits): string {
	return `the limit of ${count(limits.totalChars)} characters for all instruction files`;
}

/** Read the Review instructions of a pull request from the base branch `ref`, within the size limits. */
export async function readReviewInstructions(
	forge: Forge,
	repo: RepoRef,
	ref: string,
	diff: string,
	limits: InstructionLimits = INSTRUCTION_LIMITS,
): Promise<ReviewInstructions> {
	const notes: string[] = [];
	let folders = instructionFolders(diff);
	if (folders.length > limits.folders) {
		const left = folders.length - limits.folders;
		folders = folders.slice(0, limits.folders);
		notes.push(
			`Review instructions: the changed files are in more than ${count(limits.folders)} folders, so Open Ship left out the instruction files of the ${count(left)} deepest folders.`,
		);
	}
	const paths = folders.flatMap((folder) => INSTRUCTION_FILES.map((name) => (folder ? `${folder}/${name}` : name)));
	const texts = await Promise.all(paths.map((path) => forge.readFile(repo, path, ref)));
	const files: InstructionFile[] = [];
	let total = 0;
	for (const [index, path] of paths.entries()) {
		const text = texts[index];
		if (text === undefined || text.trim() === "") continue;
		const room = limits.totalChars - total;
		if (room <= 0) {
			notes.push(
				`Review instructions: \`${path}\` was left out, because the instruction files reached the limit of ${count(limits.totalChars)} characters.`,
			);
			continue;
		}
		const keep = Math.min(text.length, limits.fileChars, room);
		if (keep < text.length) {
			const limit = keep === limits.fileChars ? fileLimit(limits) : totalLimit(limits);
			notes.push(
				`Review instructions: \`${path}\` has ${count(text.length)} characters. Open Ship read the first ${count(keep)} and left out the rest, because of ${limit}.`,
			);
		}
		files.push({ path, text: text.slice(0, keep) });
		total += keep;
		if (path !== ROOT_REVIEW) continue;
		// An included file is read whole or not at all, and the files it includes are not read.
		const includes = includedPaths(text.slice(0, keep)).filter((include) => !paths.includes(include));
		const included = await Promise.all(
			includes.slice(0, limits.includes).map((include) => forge.readFile(repo, include, ref)),
		);
		for (const [n, include] of includes.entries()) {
			const from = `Review instructions: ${ROOT_REVIEW} includes \`${include}\``;
			if (n >= limits.includes) {
				notes.push(
					`${from}. Open Ship left it out, because ${ROOT_REVIEW} can include at most ${count(limits.includes)} files.`,
				);
				continue;
			}
			const text = included[n];
			if (text === undefined) {
				notes.push(`${from}, but the base branch has no such file, so Open Ship left it out.`);
				continue;
			}
			if (text.trim() === "") continue;
			const limit =
				text.length > limits.fileChars ? fileLimit(limits) : text.length > limits.totalChars - total ? totalLimit(limits) : null;
			if (limit !== null) {
				notes.push(`${from}, which has ${count(text.length)} characters. Open Ship left it out, because of ${limit}.`);
				continue;
			}
			files.push({ path: include, text, includedFrom: ROOT_REVIEW });
			total += text.length;
		}
	}
	return { files, notes };
}

/** The prompt section that gives the Review instructions to a Lens or the verifier; empty when there are none. */
export function instructionsPrompt(instructions: ReviewInstructions | null | undefined): string {
	if (!instructions || instructions.files.length === 0) return "";
	const files = instructions.files
		.map((f) => {
			const from = f.includedFrom === undefined ? "" : ` included-from="${f.includedFrom}"`;
			return `<file path="${f.path}"${from}>\n${f.text.trim()}\n</file>`;
		})
		.join("\n\n");
	return `\nReview instructions of this repository, from the base branch. Follow them when they say what to check, what to skip and how to rate Severity. An instruction file applies to the files in its folder and below it, and a file that REVIEW.md includes applies where REVIEW.md applies.\n\n${files}`;
}

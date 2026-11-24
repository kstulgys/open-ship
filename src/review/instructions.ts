// Review instructions: REVIEW.md and the agent instruction files (AGENTS.md, CLAUDE.md) that a Review follows. They are
// read from the base branch, at the root and in the parent folders of changed files, so a pull request cannot change
// the instructions of its own Review.
import type { Forge, RepoRef } from "../forge/forge.ts";
import { changedFiles } from "./diff.ts";

export const INSTRUCTION_FILES = ["REVIEW.md", "AGENTS.md", "CLAUDE.md"] as const;

export interface InstructionLimits {
	/** Characters read from one file. */
	readonly fileChars: number;
	/** Characters read from all files together. */
	readonly totalChars: number;
	/** Folders searched for instruction files, the root first. */
	readonly folders: number;
}

export const INSTRUCTION_LIMITS: InstructionLimits = { fileChars: 20_000, totalChars: 60_000, folders: 30 };

export type InstructionFile = { path: string; text: string };

/** The instruction files a Review follows, and a note for each one that a size limit cut. */
export type ReviewInstructions = { files: InstructionFile[]; notes: string[] };

/** The root (`""`) and every parent folder of the changed files, the root first, then by depth and name. */
export function instructionFolders(diff: string): string[] {
	const folders = new Set<string>([""]);
	for (const path of changedFiles(diff)) {
		const parts = path.split("/").slice(0, -1);
		for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join("/"));
	}
	const depth = (folder: string) => (folder === "" ? 0 : folder.split("/").length);
	return [...folders].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
}

function count(n: number): string {
	return n.toLocaleString("en-US");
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
	paths.forEach((path, index) => {
		const text = texts[index];
		if (text === undefined || text.trim() === "") return;
		const room = limits.totalChars - total;
		if (room <= 0) {
			notes.push(
				`Review instructions: \`${path}\` was left out, because the instruction files reached the limit of ${count(limits.totalChars)} characters.`,
			);
			return;
		}
		const keep = Math.min(text.length, limits.fileChars, room);
		if (keep < text.length) {
			const limit = keep === limits.fileChars ? `the limit of ${count(limits.fileChars)} characters for one file` : `the limit of ${count(limits.totalChars)} characters for all instruction files`;
			notes.push(
				`Review instructions: \`${path}\` has ${count(text.length)} characters. Open Ship read the first ${count(keep)} and left out the rest, because of ${limit}.`,
			);
		}
		files.push({ path, text: text.slice(0, keep) });
		total += keep;
	});
	return { files, notes };
}

/** The prompt section that gives the Review instructions to a Lens or the verifier; empty when there are none. */
export function instructionsPrompt(instructions: ReviewInstructions | null | undefined): string {
	if (!instructions || instructions.files.length === 0) return "";
	const files = instructions.files.map((f) => `<file path="${f.path}">\n${f.text.trim()}\n</file>`).join("\n\n");
	return `\nReview instructions of this repository, from the base branch. Follow them when they say what to check, what to skip and how to rate Severity. An instruction file applies to the files in its folder and below it.\n\n${files}`;
}

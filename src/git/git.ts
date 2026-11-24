// Host-side git: runs the git command line on the Instance host. Only trusted code calls it, never with arguments
// that a model wrote unchecked.
import { spawn } from "node:child_process";

export class GitError extends Error {
	readonly args: readonly string[];
	readonly exitCode: number | null;
	readonly stderr: string;

	constructor(args: readonly string[], exitCode: number | null, stderr: string) {
		super(`git ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim()}`);
		this.name = "GitError";
		this.args = args;
		this.exitCode = exitCode;
		this.stderr = stderr;
	}
}

export interface GitOptions {
	readonly cwd: string;
	/** Added to the environment of the Instance process. */
	readonly env?: Readonly<Record<string, string>>;
	readonly input?: Uint8Array | string;
}

/** Run git and return its standard output as bytes. Throws `GitError` on a nonzero exit. */
export function gitBytes(args: readonly string[], options: GitOptions): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			cwd: options.cwd,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve(Buffer.concat(out));
			else reject(new GitError(args, code, Buffer.concat(err).toString("utf8")));
		});
		child.stdin.end(options.input);
	});
}

/** Run git and return its standard output as text, without the last newline. */
export async function git(args: readonly string[], options: GitOptions): Promise<string> {
	return (await gitBytes(args, options)).toString("utf8").replace(/\n$/, "");
}

/** True when `ancestor` is `descendant` or one of its ancestors. */
export async function isAncestor(ancestor: string, descendant: string, options: GitOptions): Promise<boolean> {
	try {
		await gitBytes(["merge-base", "--is-ancestor", ancestor, descendant], options);
		return true;
	} catch (error) {
		if (error instanceof GitError && error.exitCode === 1) return false;
		throw error;
	}
}

export function isFullSha(value: string): boolean {
	return /^[0-9a-f]{40}$/.test(value);
}

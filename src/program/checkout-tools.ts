// Read-only checkout tools for the agents of a Review: read, grep, find and ls over one folder, and no shell.
// The checkout is untrusted pull request content, so every path must resolve inside the checkout after symlinks.
// They are pi tools: the Pi harness of each agent session runs them, as @alchemy.run/pi runs its own coding tools.
import { realpath } from "node:fs/promises";
import { relative, sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { type ExecutionEnv, err, FileError, type Result } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createReadTool } from "@earendil-works/pi-durable/tools";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";

const MAX_LINES = 200;
const MAX_BYTES = 50_000;
const MAX_COLUMNS = 300;

/** The real environment and root behind each confined environment, for grep and find, which run ripgrep. */
const roots = new WeakMap<ExecutionEnv, { base: ExecutionEnv; root: string }>();

const GUARDED = [
	"readTextFile",
	"openTextLineReader",
	"readTextLines",
	"readBinaryFile",
	"openBinaryReader",
	"fileInfo",
	"listDir",
	"listFiles",
	"openDirReader",
	"exists",
	"canonicalPath",
] as const;

const REFUSED = [
	"writeFile",
	"appendFile",
	"truncateFile",
	"flushFile",
	"renameFile",
	"remove",
	"createDir",
	"createTempDir",
	"createTempFile",
] as const;

/** An environment that reads only inside `folder`, refuses every write, and has no shell. */
export async function checkoutEnv(folder: string): Promise<ExecutionEnv> {
	const root = await realpath(folder);
	const base = new NodeExecutionEnv({ cwd: root });
	const inside = (path: string) => path === root || path.startsWith(root + sep);
	async function check(path: string, c: Context): Promise<Result<string, FileError>> {
		const absolute = await base.absolutePath(path, c);
		if (!absolute.ok) return absolute;
		const real = await base.canonicalPath(absolute.value, c);
		// A missing file has no canonical path; check its plain path, so the error says "not found" only inside.
		return inside(real.ok ? real.value : absolute.value)
			? absolute
			: err(new FileError("permission_denied", "Path is outside the checkout", path));
	}
	const env = Object.create(base) as Record<string, unknown>;
	for (const method of GUARDED) {
		env[method] = async (path: string, ...rest: unknown[]) => {
			const checked = await check(path, rest.at(-1) as Context);
			if (!checked.ok) return checked;
			return (base as unknown as Record<string, (...args: unknown[]) => unknown>)[method]!.call(base, checked.value, ...rest);
		};
	}
	for (const method of REFUSED) {
		env[method] = async () => err(new FileError("permission_denied", "The checkout is read-only"));
	}
	env.exec = async () => err(new Error("A Review has no shell"));
	env.watch = async () => err(new FileError("not_supported", "The checkout cannot be watched"));
	const confined = env as unknown as ExecutionEnv;
	roots.set(confined, { base, root });
	return confined;
}

/** Resolve a tool's path argument inside the checkout, as a path relative to the root ("" for the root). */
async function resolveInside(env: ExecutionEnv | undefined, path: string, c: Context) {
	const found = env && roots.get(env);
	if (!env || !found) throw new Error("This tool works only in a Review checkout");
	const checked = await env.canonicalPath(path, c);
	if (!checked.ok) throw checked.error;
	return { ...found, path: relative(found.root, checked.value) };
}

/** Run ripgrep in the checkout. Exit 1 means "nothing found". */
async function ripgrep(base: ExecutionEnv, root: string, args: readonly string[], c: Context): Promise<string[] | null> {
	let out = "";
	let errors = "";
	const result = await base.exec(["rg", "--no-config", "--hidden", "--glob", "!.git", ...args], {
		cwd: root,
		timeout: 30,
		inheritEnv: false,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		onOutput: (text, _c, info) => {
			if (info.stream === "stdout") out += text;
			else errors += text;
		},
	}, c);
	if (!result.ok) throw result.error;
	if (result.value.exitCode === 1) return null;
	if (result.value.exitCode !== 0) throw new Error(errors.trim() || `ripgrep exited with ${result.value.exitCode}`);
	return out.split("\n").filter((line) => line !== "");
}

function capped(lines: readonly string[], what: string): string {
	const kept: string[] = [];
	let bytes = 0;
	for (const line of lines) {
		const short = line.length > MAX_COLUMNS ? `${line.slice(0, MAX_COLUMNS)}...` : line;
		if (kept.length >= MAX_LINES || bytes + short.length > MAX_BYTES) {
			kept.push(`[${lines.length - kept.length} more ${what} not shown; narrow the search]`);
			break;
		}
		kept.push(short);
		bytes += short.length + 1;
	}
	return kept.join("\n");
}

const grepTool = defineTool({
	name: "grep",
	description:
		"Search file contents in the checkout with a regular expression (ripgrep syntax). Returns path:line:text for each match.",
	parameters: obj({
		pattern: str({ description: "Regular expression to search for" }),
		path: opt(str({ description: "File or folder to search, relative to the repository root. Default: the whole checkout" })),
		glob: opt(str({ description: "Only search files that match this glob, for example *.ts" })),
		ignore_case: opt(bool({ description: "Match without regard to case" })),
	}),
	replay: "safe",
	async execute(args, api, c) {
		const { base, root, path } = await resolveInside(api.env, args.path ?? ".", c);
		const lines = await ripgrep(
			base,
			root,
			[
				"--line-number",
				"--no-heading",
				"--with-filename",
				"--color",
				"never",
				"--max-count",
				"50",
				...(args.ignore_case ? ["--ignore-case"] : []),
				...(args.glob ? ["--glob", args.glob] : []),
				"-e",
				args.pattern,
				...(path ? ["--", path] : []),
			],
			c,
		);
		const text = lines === null ? "No matches." : capped(lines, "matches");
		return { output: [{ type: "text", text }] };
	},
});

const findTool = defineTool({
	name: "find",
	description: "Find files in the checkout whose path matches a glob, for example *.ts or src/**/*.test.ts.",
	parameters: obj({
		pattern: str({ description: "Glob pattern to match file paths against" }),
		path: opt(str({ description: "Folder to search, relative to the repository root. Default: the whole checkout" })),
	}),
	replay: "safe",
	async execute(args, api, c) {
		const { base, root, path } = await resolveInside(api.env, args.path ?? ".", c);
		const lines = await ripgrep(base, root, ["--files", "--glob", args.pattern, ...(path ? ["--", path] : [])], c);
		const text = lines === null ? "No files found." : capped([...lines].sort(), "files");
		return { output: [{ type: "text", text }] };
	},
});

const lsTool = defineTool({
	name: "ls",
	description: "List a folder of the checkout. Folders end with /.",
	parameters: obj({
		path: opt(str({ description: "Folder to list, relative to the repository root. Default: the root" })),
	}),
	replay: "safe",
	async execute(args, api, c) {
		if (!api.env || !roots.has(api.env)) throw new Error("This tool works only in a Review checkout");
		const listed = await api.env.listDir(args.path ?? ".", c);
		if (!listed.ok) throw listed.error;
		const names = listed.value.map((f) => f.name + (f.kind === "directory" ? "/" : "")).sort();
		return { output: [{ type: "text", text: names.length === 0 ? "(empty folder)" : capped(names, "entries") }] };
	},
});

/** The read tool, safe to run again after a restart. Checkout and Sandbox agents share it: it reads through the env. */
export const READ_TOOL = { ...createReadTool(), replay: "safe" } as ToolRegistration;

/** read, grep, find and ls: the tools of an agent that has a read-only checkout. */
export const CHECKOUT_TOOLS: readonly ToolRegistration[] = [
	READ_TOOL,
	grepTool as ToolRegistration,
	findTool as ToolRegistration,
	lsTool as ToolRegistration,
];

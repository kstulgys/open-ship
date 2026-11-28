// The tutorials under docs/tutorials/ are steps that a person or a coding agent follows word for word. This test reads
// them as that reader does: each YAML snippet must parse with the parser of the file that its first line names, each
// Model role of an Instance config must name a model that its provider has, each Command must parse, and each relative
// link must lead to a file (and heading) that exists. It does not check prose.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { parseClassifier } from "../src/approvals/classifiers.ts";
import { parsePolicies, policyFolder, type PolicyFile } from "../src/approvals/policy.ts";
import { commandOfAlias, parseCommand, reviewCommandMode } from "../src/dispatcher/dispatcher.ts";
import { InstanceConfigError, parseInstanceConfig } from "../src/instance-config/instance-config.ts";
import { createInstanceModels } from "../src/models/models.ts";
import { parseRepoConfig } from "../src/repo-config/repo-config.ts";

const ROOT = resolve(import.meta.dirname, "..");
const TUTORIALS = join(ROOT, "docs", "tutorials");
const HUB = join(ROOT, "docs", "tutorials.md");
const README = join(ROOT, "README.md");

/** A folder for the files that an Instance config names, such as the GitHub App key that setup writes. */
const FILES = mkdtempSync(join(tmpdir(), "open-ship-tutorials-"));
afterAll(() => rmSync(FILES, { recursive: true, force: true }));

/** Each environment variable that a snippet names is set, as the Operator sets it on the host. */
const ENV = new Proxy({} as Record<string, string>, { get: (_, name) => (typeof name === "string" ? "tutorial-value" : undefined) });

/** A file that exists and is not empty, for a `*_file` key. */
function aFile(name: string): string {
	const path = join(FILES, name.replace(/[^\w.-]/g, "_"));
	writeFileSync(path, "tutorial-value\n");
	return path;
}

/** The `github` lines that the setup page shows. Setup state needs none; the Instance after setup needs them. */
function githubLines(): Record<string, unknown> {
	return { app_id: 1, private_key_file: "/data/github-app/private-key.pem", webhook_secret_file: "/data/github-app/webhook-secret" };
}

/** The smallest whole file of each kind, for a snippet that shows only a part of its file. */
const WHOLE: Record<Kind, () => Record<string, unknown>> = {
	instance: () => ({
		data_dir: "/data",
		github: githubLines(),
		credentials: { anthropic: { type: "api_key", env: "ANTHROPIC_API_KEY" } },
		model_roles: { lens: { provider: "anthropic", model: "claude-haiku-4-5", credential: "anthropic" } },
		repos: ["acme/app"],
	}),
	repo: () => ({}),
	policy: () => ({ version: 1 }),
	nested: () => ({ version: 1 }),
	classifier: () => ({ version: 1, description: "A tutorial Classifier.", model: "classifier", prompt: "Answer.", outputs: { ok: { type: "boolean" } } }),
};

type Kind = "instance" | "repo" | "policy" | "nested" | "classifier";

/** The kind of file that a snippet's first comment names, or `undefined` for a file this test has no parser for. */
function kindOf(file: string): Kind | undefined {
	if (file === "open-ship.yml" || file === "OPEN_SHIP_CONFIG_YAML") return "instance";
	if (file === ".open-ship/config.yml") return "repo";
	if (/^\.open-ship\/classifiers\/[^/]+\/def\.ya?ml$/.test(file)) return "classifier";
	const folder = policyFolder(file);
	if (folder === "") return "policy";
	if (folder !== undefined) return "nested";
	return undefined;
}

/** `# <file>`, or `# <file> (part)` for a snippet that shows only part of its file, with an optional `: <note>`. */
const FILE_COMMENT = /^#\s+(\S+?)(\s+\(part\))?(?::.*)?$/;

function isMapping(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `part` laid over `whole`: mappings merge key by key, and each other value of `part` replaces the one in `whole`. */
function overlay(whole: Record<string, unknown>, part: Record<string, unknown>): Record<string, unknown> {
	const out = { ...whole };
	for (const [key, value] of Object.entries(part)) out[key] = isMapping(value) && isMapping(out[key]) ? overlay(out[key], value) : value;
	return out;
}

/** Each `*_file` value pointed at a file that exists: the Operator's host has the files that the config names. */
function withFiles(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withFiles);
	if (!isMapping(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, v]) => [key, key.endsWith("_file") && typeof v === "string" ? aFile(v) : withFiles(v)]),
	);
}

interface Snippet {
	readonly line: number;
	readonly lang: string;
	readonly text: string;
}

/** The fenced code blocks of a page, with the line of the opening fence. */
function snippets(markdown: string): Snippet[] {
	const out: Snippet[] = [];
	const lines = markdown.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const open = /^(\s*)(`{3,}|~{3,})\s*([\w-]*)/.exec(lines[i]!);
		if (!open) continue;
		const [, indent, fence, lang] = open;
		const body: string[] = [];
		let j = i + 1;
		for (; j < lines.length && !lines[j]!.trimStart().startsWith(fence!); j++) body.push(lines[j]!.slice(indent!.length));
		out.push({ line: i + 1, lang: lang!.toLowerCase(), text: body.join("\n") });
		i = j;
	}
	return out;
}

/**
 * What the reader has after the pages before: the root Policy that a Nested Policy inherits its Locals from, and the
 * Instance config that the earlier snippets built, which a part of the Instance config goes into.
 */
interface ReaderState {
	rootPolicy?: string;
	instance?: Record<string, unknown>;
}

/** The problems of one YAML snippet: no file comment, a file with no parser here, or each error of the parser. */
async function checkYaml(snippet: Snippet, state: ReaderState = {}): Promise<string[]> {
	const first = snippet.text.split("\n", 1)[0]!.trim();
	const comment = FILE_COMMENT.exec(first);
	if (!comment) return [`line ${snippet.line}: the first line of a YAML snippet must name its file, such as \`# .open-ship/config.yml\``];
	const [, file, part] = comment;
	const kind = kindOf(file!);
	if (!kind) return [`line ${snippet.line}: \`${file}\` is no file that this test can parse`];
	let raw: unknown;
	try {
		raw = parse(snippet.text) ?? {};
	} catch (error) {
		return [`line ${snippet.line}: not valid YAML: ${(error as Error).message.split("\n")[0]}`];
	}
	if (!isMapping(raw)) return [`line ${snippet.line}: the snippet is not a YAML mapping`];
	// An Instance config with no `github` block is the one that setup state starts with; it runs once the Operator adds
	// the `github` lines that the setup page shows.
	const base = kind === "instance" && state.instance !== undefined ? state.instance : WHOLE[kind]();
	const whole = part ? overlay(base, raw) : kind === "instance" && raw.github === undefined ? { ...raw, github: githubLines() } : raw;
	const text = part ? stringify(whole) : kind === "instance" ? stringify(whole) : snippet.text;
	const errors = await parseAs(kind, file!, kind === "instance" ? stringify(withFiles(whole)) : text, state);
	if (kind === "policy" && errors.length === 0) state.rootPolicy = text;
	if (kind === "instance" && errors.length === 0) state.instance = whole;
	return errors.map((e) => `line ${snippet.line}: ${file}: ${e}`);
}

async function parseAs(kind: Kind, file: string, text: string, state: ReaderState): Promise<readonly string[]> {
	switch (kind) {
		case "instance":
			try {
				parseInstanceConfig(text, ENV, { baseDir: FILES });
			} catch (error) {
				if (error instanceof InstanceConfigError) return [error.message];
				throw error;
			}
			return modelProblems(text);
		case "repo": {
			const result = parseRepoConfig(text);
			return result.ok ? [] : result.errors;
		}
		case "policy":
		case "nested": {
			const files: PolicyFile[] = [];
			if (kind === "nested") {
				if (state.rootPolicy === undefined) return ["a Nested Policy needs a root Policy snippet on this page or an earlier one"];
				files.push({ folder: "", path: ".open-ship/approvals.yml", text: state.rootPolicy });
			}
			files.push({ folder: policyFolder(file)!, path: file, text });
			const result = parsePolicies(files);
			return result.ok ? [] : result.errors.map((e) => `${result.path}: ${e}`);
		}
		case "classifier": {
			const name = file.split("/")[2]!;
			const def = parse(text) as Record<string, unknown>;
			const result = parseClassifier(name, text, def.prompt === undefined ? "The prompt of the tutorial." : undefined);
			return result.ok ? [] : result.errors;
		}
	}
}

/**
 * The problems that the Instance finds when it starts: a provider that it does not know, or a model that the provider
 * does not have. The data folder is a scratch folder, so the check reads no sign-ins of this computer.
 */
async function modelProblems(text: string): Promise<readonly string[]> {
	const config = parseInstanceConfig(stringify({ ...(parse(text) as Record<string, unknown>), data_dir: FILES }), ENV, { baseDir: FILES });
	try {
		await createInstanceModels(config);
		return [];
	} catch (error) {
		if (error instanceof InstanceConfigError) return error.issues;
		throw error;
	}
}

/** The Commands of a page: each code span or code line that starts with the trigger phrase. */
function commands(markdown: string, triggerPhrase: string): string[] {
	const found = [...markdown.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!.trim());
	for (const s of snippets(markdown)) found.push(...s.text.split("\n").map((l) => l.trim()));
	return found.filter((text) => text.toLowerCase().startsWith(`${triggerPhrase.toLowerCase()} `) || text.toLowerCase() === triggerPhrase.toLowerCase());
}

/** The problem of one Command, or `undefined` when Open Ship reads it as a Command. */
function checkCommand(text: string, triggerPhrase: string): string | undefined {
	const parsed = parseCommand(text, triggerPhrase);
	if (parsed === undefined || parsed.name === "") return `\`${text}\` is no Command`;
	const command = commandOfAlias(parsed);
	if (command.name === "review" && reviewCommandMode(command.args) === undefined) return `\`${text}\`: \`review\` takes no argument \`${command.args}\``;
	return undefined;
}

/** The GitHub anchor of each heading of a page. */
function anchors(markdown: string): Set<string> {
	const seen = new Map<string, number>();
	const out = new Set<string>();
	const withoutCode = markdown.replace(/^(`{3,}|~{3,})[\s\S]*?^\1/gm, "");
	for (const m of withoutCode.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
		const slug = m[1]!
			.toLowerCase()
			.replace(/[^\p{L}\p{N}\s_-]/gu, "")
			.replace(/\s/g, "-");
		const n = seen.get(slug) ?? 0;
		seen.set(slug, n + 1);
		out.add(n === 0 ? slug : `${slug}-${n}`);
	}
	return out;
}

/** The problems of each relative link of a page: a file that does not exist, or a heading that the file does not have. */
function checkLinks(markdown: string, pagePath: string): string[] {
	const problems: string[] = [];
	const withoutCode = markdown.replace(/^(`{3,}|~{3,})[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, "");
	for (const m of withoutCode.matchAll(/\]\(([^)\s]+)\)/g)) {
		const target = m[1]!;
		if (/^[a-z][a-z\d+.-]*:/i.test(target)) continue;
		const [path, anchor] = target.split("#", 2) as [string, string | undefined];
		const file = path === "" ? pagePath : resolve(dirname(pagePath), path);
		if (!existsSync(file)) {
			problems.push(`link ${target}: no file ${relative(ROOT, file)}`);
			continue;
		}
		if (anchor !== undefined && file.endsWith(".md") && !anchors(readFileSync(file, "utf8")).has(anchor)) {
			problems.push(`link ${target}: ${relative(ROOT, file)} has no heading #${anchor}`);
		}
	}
	return problems;
}

/** Each problem of a page, as a reader who follows the pages in order meets it. */
async function checkPage(markdown: string, pagePath: string, triggerPhrase: string, state: ReaderState = {}): Promise<string[]> {
	const problems: string[] = [];
	for (const s of snippets(markdown)) if (s.lang === "yaml" || s.lang === "yml") problems.push(...(await checkYaml(s, state)));
	for (const c of commands(markdown, triggerPhrase)) {
		const problem = checkCommand(c, triggerPhrase);
		if (problem) problems.push(problem);
	}
	problems.push(...checkLinks(markdown, pagePath));
	return problems;
}

/** The trigger phrase of an Instance config that sets none. */
const TRIGGER_PHRASE = parseInstanceConfig(stringify(withFiles(WHOLE.instance())), ENV, { baseDir: FILES }).triggerPhrase;

const pages = existsSync(TUTORIALS)
	? readdirSync(TUTORIALS)
			.filter((name) => name.endsWith(".md"))
			.sort()
	: [];

describe("The tutorials", () => {
	it("have a hub page that links each tutorial", () => {
		expect(existsSync(HUB), "docs/tutorials.md").toBe(true);
		expect(pages.length).toBeGreaterThan(0);
		const hub = readFileSync(HUB, "utf8");
		for (const page of pages) expect(hub, `the hub page links ${page}`).toContain(`](tutorials/${page})`);
	});

	it("have a hub page whose links lead to files that exist", async () => {
		expect(await checkPage(readFileSync(HUB, "utf8"), HUB, TRIGGER_PHRASE)).toEqual([]);
	});

	it("are the first entry of the Docs list of the README, whose links lead to files that exist", () => {
		const readme = readFileSync(README, "utf8");
		const docs = /^## Docs\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readme)?.[1] ?? "";
		expect(/\]\(([^)\s]+)\)/.exec(docs)?.[1], "the first link of the Docs list").toBe("docs/tutorials.md");
		expect(checkLinks(readme, README)).toEqual([]);
	});

	// The pages build on each other, so one reader walks them in order: a Nested Policy inherits from a root Policy that an
	// earlier page wrote.
	const reader: ReaderState = {};
	const problems = new Map(pages.map((page) => [page, checkPage(readFileSync(join(TUTORIALS, page), "utf8"), join(TUTORIALS, page), TRIGGER_PHRASE, reader)]));
	it.each(pages)("%s: each snippet, Command and link works", async (page) => {
		expect(await problems.get(page)).toEqual([]);
	});
});

describe("The tutorial check", () => {
	const page = join(TUTORIALS, "check.md");
	const check = (markdown: string) => checkPage(markdown, page, TRIGGER_PHRASE);

	it("parses a YAML snippet with the parser of the file that its first line names", async () => {
		expect(await check("```yaml\n# .open-ship/config.yml\nreview:\n  trigger: manual\n```\n")).toEqual([]);
		expect(await check("```yaml\n# .open-ship/config.yml\nreview:\n  trigger: sometimes\n```\n")).toEqual([
			"line 1: .open-ship/config.yml: `review.trigger`: must be one of once, every-push, manual (found \"sometimes\")",
		]);
	});

	it("refuses a YAML snippet whose first line names no file", async () => {
		expect(await check("```yaml\nreview:\n  trigger: manual\n```\n")).toEqual([
			"line 1: the first line of a YAML snippet must name its file, such as `# .open-ship/config.yml`",
		]);
	});

	it("checks a part of a file inside a whole file of its kind", async () => {
		expect(await check("```yaml\n# OPEN_SHIP_CONFIG_YAML (part)\nrepos:\n  - acme/app\n```\n")).toEqual([]);
		expect((await check("```yaml\n# OPEN_SHIP_CONFIG_YAML (part)\nrepoz:\n  - acme/app\n```\n"))[0]).toContain("repoz: unknown key");
	});

	it("checks a part of the Instance config inside the Instance config that the earlier parts built", async () => {
		const dashboard =
			"```yaml\n# OPEN_SHIP_CONFIG_YAML (part)\ndashboard:\n  organization: acme\n  client_id: Iv1.0123456789abcdef\n  client_secret_file: /data/github-app/client-secret\n```\n";
		const personal = "```yaml\n# OPEN_SHIP_CONFIG_YAML (part)\npersonal_sign_ins: {}\n```\n";
		expect(await check(`${dashboard}\n${personal}`)).toEqual([]);
		expect((await check(personal))[0]).toContain("personal_sign_ins: needs the dashboard block");
	});

	it("checks the model of each Model role against the models of its provider", async () => {
		const role = (model: string) =>
			`\`\`\`yaml\n# OPEN_SHIP_CONFIG_YAML (part)\nmodel_roles:\n  classifier:\n    provider: anthropic\n    model: ${model}\n    credential: anthropic\n\`\`\`\n`;
		expect(await check(role("claude-sonnet-4-6"))).toEqual([]);
		expect(await check(role("claude-sonnet-0-0"))).toEqual([
			"line 1: OPEN_SHIP_CONFIG_YAML: model_roles.classifier.model: provider anthropic has no model claude-sonnet-0-0",
		]);
	});

	it("parses each Command with the default trigger phrase", async () => {
		expect(await check("Comment `@open-ship review always`.")).toEqual([]);
		expect(await check("Comment `@open-ship review sometimes`.")).toEqual(["`@open-ship review sometimes`: `review` takes no argument `sometimes`"]);
	});

	it("refuses a relative link to a file or a heading that does not exist", async () => {
		expect(await check("See [Railway](../hosting/railway.md#railway).")).toEqual([]);
		expect(await check("See [Fly](../hosting/flyio.md).")).toEqual(["link ../hosting/flyio.md: no file docs/hosting/flyio.md"]);
		expect(await check("See [Railway](../hosting/railway.md#no-such-step).")).toEqual([
			"link ../hosting/railway.md#no-such-step: docs/hosting/railway.md has no heading #no-such-step",
		]);
	});
});

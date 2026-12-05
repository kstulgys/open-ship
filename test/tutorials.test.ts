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
import { type InstanceConfig, InstanceConfigError, parseInstanceConfig, type SavedGitHubApp } from "../src/instance-config/instance-config.ts";
import { createInstanceModels } from "../src/models/models.ts";
import { parseRepoConfig } from "../src/repo-config/repo-config.ts";

const ROOT = resolve(import.meta.dirname, "..");
const TUTORIALS = join(ROOT, "docs", "tutorials");
const HUB = join(ROOT, "docs", "tutorials.md");
const README = join(ROOT, "README.md");

/** A scratch folder for the files that an Instance config names, such as the GitHub App key that setup writes. */
const SCRATCH_DIR = mkdtempSync(join(tmpdir(), "open-ship-tutorials-"));
afterAll(() => rmSync(SCRATCH_DIR, { recursive: true, force: true }));

/** Each environment variable that a snippet names is set, as the Operator sets it on the host. */
const ENV = new Proxy({} as Record<string, string>, { get: (_, name) => (typeof name === "string" ? "tutorial-value" : undefined) });

/** Writes a file that exists and is not empty for a `*_file` key, and returns its path in the scratch folder. */
function scratchFileFor(name: string): string {
	const path = join(SCRATCH_DIR, name.replace(/[^\w.-]/g, "_"));
	writeFileSync(path, "tutorial-value\n");
	return path;
}

/**
 * The GitHub App that the setup page of tutorial 01 writes to the data folder. An Instance config with no
 * `github.app_id` takes the `github` keys, and the dashboard client ID and client secret, from it.
 */
function savedApp(): SavedGitHubApp {
	return {
		folder: SCRATCH_DIR,
		appId: 1,
		privateKeyFile: scratchFileFor("/data/github-app/private-key.pem"),
		webhookSecretFile: scratchFileFor("/data/github-app/webhook-secret"),
		clientId: "Iv1.0123456789abcdef",
		clientSecretFile: scratchFileFor("/data/github-app/client-secret"),
	};
}

/** The smallest Instance config that runs after setup, for a snippet that shows only a part of it. */
function smallestInstanceConfig(): Record<string, unknown> {
	return {
		data_dir: "/data",
		credentials: { anthropic: { type: "api_key", env: "ANTHROPIC_API_KEY" } },
		model_roles: { lens: { provider: "anthropic", model: "claude-haiku-4-5", credential: "anthropic" } },
		repos: ["acme/app"],
	};
}

/** The files of a Repo that a snippet can show, besides the Instance config. */
type RepoFileKind = "repo" | "policy" | "nested" | "classifier";
type Kind = "instance" | RepoFileKind;

/** The smallest whole file of each Repo file kind, for a snippet that shows only a part of its file. */
const SMALLEST_REPO_FILE: Record<RepoFileKind, () => Record<string, unknown>> = {
	repo: () => ({}),
	policy: () => ({ version: 1 }),
	nested: () => ({ version: 1 }),
	classifier: () => ({ version: 1, description: "A tutorial Classifier.", model: "classifier", prompt: "Answer.", outputs: { ok: { type: "boolean" } } }),
};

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
		Object.entries(value).map(([key, v]) => [key, key.endsWith("_file") && typeof v === "string" ? scratchFileFor(v) : withFiles(v)]),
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
	const errors =
		kind === "instance"
			? await checkInstanceConfig(raw, part !== undefined, state)
			: checkRepoFile(kind, file!, part ? stringify(overlay(SMALLEST_REPO_FILE[kind](), raw)) : snippet.text, state);
	return errors.map((e) => `line ${snippet.line}: ${file}: ${e}`);
}

/**
 * The problems that the Instance finds when it starts with this Instance config after setup. A part goes into the
 * Instance config that the earlier snippets built. A config with no `github.app_id` is the one that setup state starts
 * with; after setup, the Instance takes the GitHub App from the data folder.
 */
async function checkInstanceConfig(raw: Record<string, unknown>, isPart: boolean, state: ReaderState): Promise<readonly string[]> {
	const whole = isPart ? overlay(state.instance ?? smallestInstanceConfig(), raw) : raw;
	// The data folder is the scratch folder, so the model check reads no sign-ins of this computer.
	const text = stringify({ ...(withFiles(whole) as Record<string, unknown>), data_dir: SCRATCH_DIR });
	const fromSetup = !isMapping(whole.github) || whole.github.app_id === undefined;
	let problems: readonly string[];
	try {
		problems = await modelProblems(parseInstanceConfig(text, ENV, { baseDir: SCRATCH_DIR, ...(fromSetup && { savedApp: savedApp() }) }));
	} catch (error) {
		if (error instanceof InstanceConfigError) return [error.message];
		throw error;
	}
	if (problems.length === 0) state.instance = whole;
	return problems;
}

/** The problems that the parser of a Repo config, a Policy or a Classifier definition finds in it. */
function checkRepoFile(kind: RepoFileKind, file: string, text: string, state: ReaderState): readonly string[] {
	switch (kind) {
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
			if (!result.ok) return result.errors.map((e) => `${result.path}: ${e}`);
			if (kind === "policy") state.rootPolicy = text;
			return [];
		}
		case "classifier": {
			const name = file.split("/")[2]!;
			const def = parse(text) as Record<string, unknown>;
			const result = parseClassifier(name, text, def.prompt === undefined ? "The prompt of the tutorial." : undefined);
			return result.ok ? [] : result.errors;
		}
	}
}

/** The problems that the Instance finds in its Model roles: a provider that it does not know, or a model that the provider does not have. */
async function modelProblems(config: InstanceConfig): Promise<readonly string[]> {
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

/** A page with its fenced code blocks taken out. */
function withoutFences(markdown: string): string {
	return markdown.replace(/^(`{3,}|~{3,})[\s\S]*?^\1/gm, "");
}

/** The GitHub anchor of each heading of a page. */
function anchors(markdown: string): Set<string> {
	const seen = new Map<string, number>();
	const out = new Set<string>();
	for (const m of withoutFences(markdown).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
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
	const withoutCode = withoutFences(markdown).replace(/`[^`\n]*`/g, "");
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

/** The problems of each page, as one reader who follows the pages in the given order meets them. */
async function checkPages(pages: readonly { markdown: string; path: string }[], triggerPhrase: string): Promise<string[][]> {
	const reader: ReaderState = {};
	const problems: string[][] = [];
	for (const page of pages) problems.push(await checkPage(page.markdown, page.path, triggerPhrase, reader));
	return problems;
}

/** The trigger phrase of an Instance config that sets none. */
const TRIGGER_PHRASE = parseInstanceConfig(stringify(withFiles(smallestInstanceConfig())), ENV, { baseDir: SCRATCH_DIR, savedApp: savedApp() }).triggerPhrase;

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

	it("name tutorial 01 first in the Deploy section of the README, which keeps the Railway button", () => {
		const deploy = /^## Deploy\n([\s\S]*?)(?=^## )/m.exec(readFileSync(README, "utf8"))?.[1] ?? "";
		const links = [...deploy.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
		expect(links[0], "the first link of the Deploy section").toBe("docs/tutorials/01-first-review.md");
		expect(links).toContain("https://railway.com/deploy/open-ship");
	});

	// The pages build on each other, so one reader walks them in order: a Nested Policy inherits from a root Policy that an
	// earlier page wrote.
	const problems = checkPages(
		pages.map((page) => ({ markdown: readFileSync(join(TUTORIALS, page), "utf8"), path: join(TUTORIALS, page) })),
		TRIGGER_PHRASE,
	);
	it.each(pages.map((page, i) => [page, i] as const))("%s: each snippet, Command and link works", async (_page, i) => {
		expect((await problems)[i]).toEqual([]);
	});
});

/** The keys of each table of a TOML snippet, as raw text with the quotes of a string taken off. It reads `fly.toml` and no more. */
function tomlTables(text: string): Map<string, Map<string, string>> {
	const tables = new Map<string, Map<string, string>>([["", new Map()]]);
	let current = tables.get("")!;
	for (const line of text.split("\n")) {
		const header = /^\s*(\[\[?[^\]]+\]\]?)\s*(?:#.*)?$/.exec(line);
		if (header) {
			current = new Map();
			tables.set(header[1]!, current);
			continue;
		}
		const pair = /^\s*([\w.-]+)\s*=\s*(.*?)\s*(?:#.*)?$/.exec(line);
		if (pair) current.set(pair[1]!, pair[2]!.replace(/^"(.*)"$/, "$1"));
	}
	return tables;
}

// The Fly page is the one place that names the image tag for Fly, as the Railway page is for the template. Its fly.toml
// must keep one Machine that never stops, with the volume at /data.
describe("The Fly page", () => {
	const flyToml = snippets(readFileSync(join(ROOT, "docs", "hosting", "fly.md"), "utf8")).find((s) => s.lang === "toml" && s.text.includes("[build]"));
	const tables = tomlTables(flyToml?.text ?? "");
	const value = (table: string, key: string) => tables.get(table)?.get(key);

	it("gives a fly.toml that deploys a version tag of the prebuilt image", () => {
		expect(flyToml, "a toml snippet with [build]").toBeDefined();
		expect(value("[build]", "image")).toMatch(/^ghcr\.io\/kstulgys\/open-ship:\d+\.\d+\.\d+$/);
	});

	it("mounts the volume at /data, sends to port 3000 and keeps one Machine running", () => {
		expect(value("[[mounts]]", "destination")).toBe("/data");
		expect(value("[http_service]", "internal_port")).toBe("3000");
		expect(value("[http_service]", "auto_stop_machines")).toBe("off");
		expect(value("[http_service]", "min_machines_running")).toBe("1");
	});

	it("links to the Sprites section for the Steward", () => {
		expect(readFileSync(join(ROOT, "docs", "hosting", "fly.md"), "utf8")).toContain("](../steward/remote-sandboxes.md#sprites)");
	});

	it("names the image tag that the Railway page names for the template", () => {
		const railway = readFileSync(join(ROOT, "docs", "hosting", "railway.md"), "utf8");
		const railwayImage = /The template uses the image `(ghcr\.io\/kstulgys\/open-ship:[^`]+)`/.exec(railway)?.[1];
		expect(railwayImage, "the image on the Railway page").toBeDefined();
		expect(value("[build]", "image")).toBe(railwayImage);
	});
});

/** True for a YAML snippet whose first line names the Instance config: the whole file or a part of it. */
function isInstanceSnippet(s: Snippet): boolean {
	return s.lang === "yaml" && kindOf(FILE_COMMENT.exec(s.text.split("\n", 1)[0]!.trim())?.[1] ?? "") === "instance";
}

/** The Instance config snippets of a page, parsed: the whole file or a part of it. */
function instanceConfigs(markdown: string): Record<string, unknown>[] {
	return snippets(markdown)
		.filter(isInstanceSnippet)
		.map((s) => parse(s.text) as Record<string, unknown>);
}

// Tutorial 01 runs on Fly. The Fly page is the one place for the fly.toml and the image tag, so the tutorial links to it
// and copies neither. Its Instance config has no Sandbox, because the Steward is off until tutorial 03.
describe("Tutorial 01", () => {
	const tutorial = readFileSync(join(TUTORIALS, "01-first-review.md"), "utf8");

	it("links to the Fly page, and copies no fly.toml and no image tag", () => {
		expect(tutorial).toContain("](../hosting/fly.md");
		expect(snippets(tutorial).filter((s) => s.lang === "toml")).toEqual([]);
		expect(tutorial).not.toContain("ghcr.io/kstulgys/open-ship:");
	});

	it("links to the Railway, Compose and Kubernetes pages as other hosts", () => {
		for (const page of ["railway.md", "compose.md", "kubernetes.md"]) expect(tutorial).toContain(`](../hosting/${page}`);
	});

	it("gives an Instance config with no Sandbox and asks for no E2B key", () => {
		const configs = instanceConfigs(tutorial);
		expect(configs.length).toBeGreaterThan(0);
		for (const config of configs) expect(Object.keys(config)).not.toContain("sandbox");
		expect(tutorial).not.toContain("E2B_API_KEY");
	});
});

/** The whole compose file of a page: the YAML snippet whose first line is `# compose.yaml`. */
function composeFiles(markdown: string): Record<string, unknown>[] {
	return snippets(markdown)
		.filter((s) => s.lang === "yaml" && s.text.split("\n", 1)[0]!.trim() === "# compose.yaml")
		.map((s) => parse(s.text) as Record<string, unknown>);
}

/** A page that links to the home-server or VPS page copies neither its whole compose file nor its image tag. */
function expectNoComposeFileOrImageTag(markdown: string): void {
	expect(composeFiles(markdown)).toEqual([]);
	expect(markdown).not.toContain("ghcr.io/kstulgys/open-ship:");
}

/** The `open-ship` service of a parsed compose file, or an empty mapping. */
function openShipService(file: Record<string, unknown> | undefined): Record<string, unknown> {
	const services = isMapping(file?.services) ? file.services : {};
	return isMapping(services["open-ship"]) ? services["open-ship"] : {};
}

/** The names of the top-level volumes of a parsed compose file. */
function topLevelVolumes(file: Record<string, unknown> | undefined): string[] {
	return Object.keys(isMapping(file?.volumes) ? file.volumes : {});
}

/** A list of strings in a parsed compose file, such as the `volumes` or the `ports` of a service, or an empty list. */
function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** The Platforms section of the hosting overview, and its line that starts with "After each release". */
function hostingOverview(): { platforms: string; release: string } {
	const overview = readFileSync(join(ROOT, "docs", "hosting.md"), "utf8");
	return {
		platforms: /^## Platforms\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(overview)?.[1] ?? "",
		release: /^After each release[^\n]*$/m.exec(overview)?.[0] ?? "",
	};
}

const HOME_SERVER = join(ROOT, "docs", "hosting", "home-server.md");
const VPS_PAGE = join(ROOT, "docs", "hosting", "compose.md");
const FLY_IMAGE = /^\s*image = "([^"]+)"/m.exec(readFileSync(join(ROOT, "docs", "hosting", "fly.md"), "utf8"))?.[1];

// The home-server page is the one place that names the image tag for a home server, as the Fly page is for Fly. Its
// compose file keeps one replica, keeps /data in a named volume, and mounts the Instance config read-only.
describe("The home-server page", () => {
	const page = existsSync(HOME_SERVER) ? readFileSync(HOME_SERVER, "utf8") : "";
	const files = composeFiles(page);
	const service = openShipService(files[0]);
	const volumes = stringList(service.volumes);
	const environment = isMapping(service.environment) ? service.environment : {};

	it("gives one compose file that runs a version tag of the prebuilt image, the tag of the Fly page", () => {
		expect(files).toHaveLength(1);
		expect(service.image).toMatch(/^ghcr\.io\/kstulgys\/open-ship:\d+\.\d+\.\d+$/);
		expect(FLY_IMAGE, "the image on the Fly page").toBeDefined();
		expect(service.image).toBe(FLY_IMAGE);
	});

	it("runs one replica that restarts by itself, with /data in the named volume open-ship-data", () => {
		expect(isMapping(service.deploy) && service.deploy.replicas).toBe(1);
		expect(service.restart).toBe("unless-stopped");
		expect(volumes).toContain("open-ship-data:/data");
		expect(topLevelVolumes(files[0])).toEqual(["open-ship-data"]);
	});

	it("mounts the Instance config read-only at the path that OPEN_SHIP_CONFIG names", () => {
		const config = environment.OPEN_SHIP_CONFIG;
		expect(typeof config).toBe("string");
		expect(volumes.some((v) => v.endsWith(`:${config}:ro`))).toBe(true);
	});

	it("gives links that lead to files that exist", () => {
		expect(checkLinks(page, HOME_SERVER)).toEqual([]);
	});

	it("is listed under Platforms of the hosting overview, and the release steps name it", () => {
		const { platforms, release } = hostingOverview();
		expect(platforms).toContain("](hosting/home-server.md)");
		expect(release).toContain("four places");
		expect(release).toContain("](hosting/home-server.md)");
	});
});

// The Steward section of the home-server page runs the docker Sandbox backend through the Docker socket of the same
// computer. Its compose part goes into the compose file of the page, and its Done-when line is the check-config line of
// the backend, in the form that the backend contract tests read from the code.
describe("The Steward section of the home-server page", () => {
	const page = existsSync(HOME_SERVER) ? readFileSync(HOME_SERVER, "utf8") : "";
	const section = /^## The Steward on a home server\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(page)?.[1] ?? "";
	const parts = snippets(section)
		.filter((s) => s.lang === "yaml" && /^# compose\.yaml \(part\)/.test(s.text.split("\n", 1)[0]!.trim()))
		.map((s) => parse(s.text) as Record<string, unknown>);

	it("adds the Docker socket and the group that owns it to the compose file of the page", () => {
		expect(parts).toHaveLength(1);
		const service = openShipService(overlay(composeFiles(page)[0] ?? {}, parts[0]!));
		expect(service.volumes).toEqual(["open-ship-data:/data", "./open-ship.yml:/config/open-ship.yml:ro", "/var/run/docker.sock:/var/run/docker.sock"]);
		expect(service.group_add).toEqual(["${DOCKER_GID:?set DOCKER_GID in .env}"]);
		expect(service.image, "the part keeps the other lines").toBe(FLY_IMAGE);
	});

	it("sets the docker backend in Instance config snippets that parse", async () => {
		const state: ReaderState = {};
		const yaml = snippets(page).filter(isInstanceSnippet);
		expect(yaml.length).toBeGreaterThan(0);
		const problems: string[] = [];
		for (const s of yaml) problems.push(...(await checkYaml(s, state)));
		expect(problems).toEqual([]);
		expect(isMapping(state.instance?.sandbox) && state.instance.sandbox.backend).toBe("docker");
	});

	it("ends on the check-config line of the docker backend, and links to the Docker socket warning", () => {
		expect(section).toContain("`Sandbox backend docker, environment default: working, git version <version>`");
		expect(section).toContain("](../steward/sandbox.md#docker-socket)");
	});
});

// The VPS page is the one place that names the image tag for a VPS, as the home-server page is for a home server. Its
// compose file runs the open-ship service of the home-server page, with port 3000 open only on 127.0.0.1, because the
// ports that Docker publishes skip the ufw firewall of the VPS.
describe("The VPS page", () => {
	const page = existsSync(VPS_PAGE) ? readFileSync(VPS_PAGE, "utf8") : "";
	const files = composeFiles(page);
	const service = openShipService(files[0]);
	const volumes = stringList(service.volumes);
	const environment = isMapping(service.environment) ? service.environment : {};

	it("gives one compose file that runs a version tag of the prebuilt image, the tag of the Fly page", () => {
		expect(files).toHaveLength(1);
		expect(FLY_IMAGE, "the image on the Fly page").toBeDefined();
		expect(service.image).toBe(FLY_IMAGE);
	});

	it("runs one replica that restarts by itself, with /data in the named volume open-ship-data", () => {
		expect(isMapping(service.deploy) && service.deploy.replicas).toBe(1);
		expect(service.restart).toBe("unless-stopped");
		expect(volumes).toContain("open-ship-data:/data");
		expect(topLevelVolumes(files[0])).toContain("open-ship-data");
	});

	it("mounts the Instance config read-only at the path that OPEN_SHIP_CONFIG names", () => {
		const config = environment.OPEN_SHIP_CONFIG;
		expect(typeof config).toBe("string");
		expect(volumes.some((v) => v.endsWith(`:${config}:ro`))).toBe(true);
	});

	it("publishes port 3000 on 127.0.0.1 only", () => {
		expect(service.ports).toEqual(["127.0.0.1:3000:3000"]);
	});

	it("runs caddy:2 on ports 80 and 443, with a read-only Caddyfile and its data in a named volume", () => {
		const services = isMapping(files[0]?.services) ? files[0].services : {};
		const caddy = isMapping(services.caddy) ? services.caddy : {};
		expect(caddy.image).toBe("caddy:2");
		expect(caddy.restart).toBe("unless-stopped");
		expect(caddy.ports).toEqual(["80:80", "443:443"]);
		const caddyVolumes = stringList(caddy.volumes);
		expect(caddyVolumes).toContain("./Caddyfile:/etc/caddy/Caddyfile:ro");
		const data = caddyVolumes.find((v) => v.endsWith(":/data"))?.split(":")[0];
		expect(topLevelVolumes(files[0])).toContain(data);
	});

	it("gives a Caddyfile that sends the domain of the Instance to open-ship:3000", () => {
		const caddyfiles = snippets(page).filter((s) => s.text.split("\n", 1)[0]!.trim() === "# Caddyfile");
		expect(caddyfiles).toHaveLength(1);
		expect(caddyfiles[0]!.text).toMatch(/^open-ship\.example\.com \{\n\s*reverse_proxy open-ship:3000\n\}$/m);
	});

	it("gives an Instance config with no github block that parses", async () => {
		const state: ReaderState = {};
		const yaml = snippets(page).filter(isInstanceSnippet);
		expect(yaml.length).toBeGreaterThan(0);
		const problems: string[] = [];
		for (const s of yaml) problems.push(...(await checkYaml(s, state)));
		expect(problems).toEqual([]);
		for (const config of instanceConfigs(page)) expect(Object.keys(config)).not.toContain("github");
	});

	it("gives links that lead to files and headings that exist", () => {
		expect(checkLinks(page, VPS_PAGE)).toEqual([]);
	});

	it("links to the home-server page for the Steward and for backups", () => {
		expect(page).toContain("](home-server.md#the-steward-on-a-home-server)");
		expect(page).toContain("](home-server.md#back-up-and-move-the-instance)");
	});

	it("is listed under Platforms of the hosting overview with Caddy, and the release steps name it", () => {
		const { platforms, release } = hostingOverview();
		const line = platforms.split("\n").find((l) => l.includes("](hosting/compose.md)"));
		expect(line).toContain("Caddy");
		expect(release).toContain("](hosting/compose.md)");
	});

	it("is the target of the reverse proxy link of the home-server page, at the step with the Caddyfile", () => {
		const home = readFileSync(HOME_SERVER, "utf8");
		const step = /step (\d+) of \[VPS with Docker Compose\]\(compose\.md\)/.exec(home)?.[1];
		expect(step, "the home-server page names a step of the VPS page").toBeDefined();
		const text = new RegExp(`^${step}\\. [\\s\\S]*?(?=^\\d+\\. |^## )`, "m").exec(page)?.[0] ?? "";
		expect(text).toContain("# Caddyfile");
	});
});

// A laptop runs the Instance only while it is awake. The section "On a laptop" of the home-server page says what that
// changes, and sends the reader to the backup and move steps of the same page. It copies no compose file and no image tag,
// and it keeps the sleep settings of the laptop.
describe("The section On a laptop of the home-server page", () => {
	const page = existsSync(HOME_SERVER) ? readFileSync(HOME_SERVER, "utf8") : "";
	const section = /^## On a laptop\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(page)?.[1] ?? "";

	it("is on the page", () => {
		expect(anchors(page)).toContain("on-a-laptop");
		expect(section.trim()).not.toBe("");
	});

	it("links to the backup and move section of the same page", () => {
		expect(section).toContain("](#back-up-and-move-the-instance)");
	});

	it("copies no compose file, no image tag and no sleep mask", () => {
		expectNoComposeFileOrImageTag(section);
		expect(section).not.toContain("systemctl mask");
	});
});

// Tutorial 08 runs on a home server. The home-server page is the one place for the compose file and the image tag, so
// the tutorial links to it and copies neither.
describe("Tutorial 08", () => {
	const path = join(TUTORIALS, "08-home-server.md");
	const tutorial = existsSync(path) ? readFileSync(path, "utf8") : "";

	it("links to the home-server page, and copies no compose file and no image tag", () => {
		expect(tutorial).toContain("](../hosting/home-server.md");
		expectNoComposeFileOrImageTag(tutorial);
	});

	it("gives an Instance config with no Sandbox", () => {
		const configs = instanceConfigs(tutorial);
		expect(configs.length).toBeGreaterThan(0);
		for (const config of configs) expect(Object.keys(config)).not.toContain("sandbox");
	});

	it("is linked from the hub page, the Deploy section of the README and tutorial 01", () => {
		expect(readFileSync(HUB, "utf8")).toContain("](tutorials/08-home-server.md)");
		const deploy = /^## Deploy\n([\s\S]*?)(?=^## )/m.exec(readFileSync(README, "utf8"))?.[1] ?? "";
		expect(deploy).toContain("](docs/tutorials/08-home-server.md)");
		const first = readFileSync(join(TUTORIALS, "01-first-review.md"), "utf8");
		expect(first).toContain("](08-home-server.md)");
		expect(first).toContain("](../hosting/home-server.md)");
	});

	it("is pointed at by tutorial 03 for the docker Sandbox backend on a home server", () => {
		expect(readFileSync(join(TUTORIALS, "03-steward.md"), "utf8")).toContain("](../hosting/home-server.md#the-steward-on-a-home-server)");
	});
});

// Tutorial 09 runs on a Linux VPS. The VPS page is the one place for the compose file and the image tag, so the
// tutorial links to it and copies neither.
describe("Tutorial 09", () => {
	const path = join(TUTORIALS, "09-vps.md");
	const tutorial = existsSync(path) ? readFileSync(path, "utf8") : "";

	it("links to the VPS page, and copies no compose file and no image tag", () => {
		expect(tutorial).toContain("](../hosting/compose.md");
		expectNoComposeFileOrImageTag(tutorial);
	});

	it("gives an Instance config with no Sandbox", () => {
		const configs = instanceConfigs(tutorial);
		expect(configs.length).toBeGreaterThan(0);
		for (const config of configs) expect(Object.keys(config)).not.toContain("sandbox");
	});

	it("links to steps 1, 2, 3 and 6 of the VPS page, and copies no ufw command", () => {
		for (const step of [1, 2, 3, 6]) expect(tutorial).toContain(`step ${step} of [VPS with Docker Compose](../hosting/compose.md)`);
		expect(tutorial).not.toContain("sudo ufw allow");
	});

	it("links to the Tailscale Funnel step of tutorial 08 for a VPS with no domain", () => {
		expect(tutorial).toContain("step 5 of [tutorial 08](08-home-server.md)");
	});

	it("links to the list of tutorial 08 for tutorials 02 to 07, and does not copy it", () => {
		expect(tutorial).toContain("](08-home-server.md#tutorials-02-to-07-on-a-home-server)");
		expect(tutorial).not.toContain("fly secrets set OPEN_SHIP_CONFIG_YAML");
	});

	it("is linked from the hub page, the Deploy section of the README and tutorial 01", () => {
		expect(readFileSync(HUB, "utf8")).toContain("](tutorials/09-vps.md)");
		const deploy = /^## Deploy\n([\s\S]*?)(?=^## )/m.exec(readFileSync(README, "utf8"))?.[1] ?? "";
		expect(deploy).toContain("](docs/tutorials/09-vps.md)");
		expect(readFileSync(join(TUTORIALS, "01-first-review.md"), "utf8")).toContain("](09-vps.md)");
	});
});

// Tutorial 10 runs on a Linux laptop that keeps its sleep settings. The home-server page is the one place for the compose
// file and the image tag, and its section "On a laptop" says what sleep, a taken port and a move change. So the tutorial
// links to both and copies neither, and it masks no sleep target.
describe("Tutorial 10", () => {
	const path = join(TUTORIALS, "10-laptop.md");
	const tutorial = existsSync(path) ? readFileSync(path, "utf8") : "";

	it("links to the home-server page and its section On a laptop, and copies no compose file, no image tag and no sleep mask", () => {
		expect(tutorial).toContain("](../hosting/home-server.md)");
		expect(tutorial).toContain("](../hosting/home-server.md#on-a-laptop)");
		expectNoComposeFileOrImageTag(tutorial);
		expect(tutorial).not.toContain("systemctl mask");
	});

	it("gives an Instance config, and no YAML block of the tutorial has a `sandbox` key", () => {
		expect(instanceConfigs(tutorial).length).toBeGreaterThan(0);
		const withSandbox = snippets(tutorial).filter((s) => s.lang === "yaml" && /^\s*sandbox:/m.test(s.text));
		expect(withSandbox.map((s) => s.line)).toEqual([]);
	});

	it("runs docker with no sudo after the docker group step", () => {
		expect(tutorial).toContain("`docker run --rm hello-world`");
		expect(tutorial).not.toContain("sudo docker");
	});

	it("links to the list of tutorial 08 for tutorials 02 to 07, and does not copy it", () => {
		expect(tutorial).toContain("](08-home-server.md#tutorials-02-to-07-on-a-home-server)");
		expect(tutorial).not.toContain("fly secrets set OPEN_SHIP_CONFIG_YAML");
	});

	it("is linked from the hub page, the Deploy section of the README, tutorial 01 and tutorial 08", () => {
		expect(readFileSync(HUB, "utf8")).toContain("](tutorials/10-laptop.md)");
		const deploy = /^## Deploy\n([\s\S]*?)(?=^## )/m.exec(readFileSync(README, "utf8"))?.[1] ?? "";
		expect(deploy).toContain("](docs/tutorials/10-laptop.md)");
		expect(readFileSync(join(TUTORIALS, "01-first-review.md"), "utf8")).toContain("](10-laptop.md)");
		expect(readFileSync(join(TUTORIALS, "08-home-server.md"), "utf8")).toContain("](10-laptop.md)");
	});
});

// Tutorial 03 continues on the Fly Instance of tutorial 01. The Steward runs its Sandboxes on Sprites, with a token of the
// same Fly account, so the tutorial needs no E2B key and no Railway step.
// Docker makes an empty folder when the bind-mount source is missing, and
// `docker compose config` does not find this fault. So each page that mounts
// open-ship.yml checks that it is a file before the start.
describe.each([
	["docs/hosting/home-server.md"],
	["docs/hosting/compose.md"],
	["docs/tutorials/08-home-server.md"],
	["docs/tutorials/09-vps.md"],
	["docs/tutorials/10-laptop.md"],
])("The Instance config step of %s", (page) => {
	it("checks that open-ship.yml is a file", () => {
		expect(readFileSync(join(ROOT, page), "utf8")).toContain("`ls -l open-ship.yml` prints one line that starts with `-`");
	});
});

describe("Tutorial 03", () => {
	const tutorial = readFileSync(join(TUTORIALS, "03-steward.md"), "utf8");
	const sandboxes = instanceConfigs(tutorial)
		.map((c) => c.sandbox)
		.filter(isMapping);

	it("turns on the sprites backend with fly secrets set, and names no E2B and no Railway", () => {
		expect(tutorial).toContain("fly secrets set SPRITES_TOKEN=");
		expect(tutorial).toContain("fly secrets set OPEN_SHIP_CONFIG_YAML=- < open-ship.yml");
		expect(sandboxes.length).toBeGreaterThan(0);
		for (const sandbox of sandboxes) expect(sandbox.backend).toBe("sprites");
		expect(tutorial).not.toMatch(/E2B|Railway|railway\.app/);
	});

	it("gives node-private a setup script and NPM_TOKEN, with no image or template, and links to the other forms", () => {
		const environments = sandboxes.map((s) => s.environments).filter(isMapping);
		const nodePrivate = environments.map((e) => e["node-private"]).find(isMapping);
		expect(nodePrivate, "the Sandbox environment node-private").toBeDefined();
		expect(nodePrivate!.env).toEqual(["NPM_TOKEN"]);
		expect(nodePrivate!.setup).toContain("npm ci");
		expect(Object.keys(nodePrivate!)).not.toContain("image");
		expect(Object.keys(nodePrivate!)).not.toContain("template");
		expect(tutorial).toContain("](../steward/sandbox.md#sandbox-environments)");
	});

	it("is the line of the hub page that names Sprites", () => {
		const line = readFileSync(HUB, "utf8")
			.split("\n")
			.find((l) => l.includes("](tutorials/03-steward.md)"));
		expect(line).toContain("Sprites");
		expect(line).not.toContain("E2B");
	});
});

// A config change on Fly is one edit of open-ship.yml and one fly secrets set, in each tutorial that changes it.
describe.each(["05-custom-classifier.md", "06-spend-and-payers.md"])("Tutorial %s", (page) => {
	const tutorial = readFileSync(join(TUTORIALS, page), "utf8");

	it("changes the Instance config with fly secrets set, and names no Railway service URL", () => {
		expect(tutorial).toContain("fly secrets set OPEN_SHIP_CONFIG_YAML=- < open-ship.yml");
		expect(tutorial).not.toContain(".up.railway.app");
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

	it("walks the pages in order, so a later page builds on what each earlier page set up", async () => {
		const root =
			"```yaml\n# OPEN_SHIP_CONFIG_YAML (part)\nrepos:\n  - acme/app\n```\n\n```yaml\n# .open-ship/approvals.yml\nversion: 1\nlocals:\n  clean_review:\n    override:\n      - if: \"open-ship/code_review = pass\"\n        verdict: { open_ship: approves }\nrules: []\n```\n";
		const nested =
			'```yaml\n# src/billing/.open-ship/approvals.yml\nversion: 1\nrules:\n  - purpose: Billing\n    paths: ["**"]\n    verdict: { open_ship: comments }\n    use: ["@clean_review"]\n```\n';
		expect(await checkPages([{ markdown: root, path: page }, { markdown: nested, path: page }], TRIGGER_PHRASE)).toEqual([[], []]);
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

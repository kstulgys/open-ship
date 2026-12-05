// The ADRs in docs/adr/ record each decision once. A later ADR that changes an earlier one is linked from the earlier
// one, so a reader of the earlier ADR finds the change. This test checks those links and the glossary terms that ADRs
// 0008 and 0011 add or change. It checks one rule of words: "Control plane" keeps its glossary meaning in the README,
// the docs, alchemy.run.ts, src/ and scripts/. It does not check other prose.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const ADR_DIR = join(ROOT, "docs", "adr");

/** The file name of the ADR with this number, such as `0008-...md`. */
function adrFile(number: string): string | undefined {
	return readdirSync(ADR_DIR).find((name) => name.startsWith(`${number}-`) && name.endsWith(".md"));
}

function adrText(number: string): string {
	const name = adrFile(number);
	if (name === undefined) throw new Error(`docs/adr has no ADR ${number}`);
	return readFileSync(join(ADR_DIR, name), "utf8");
}

/** Each Markdown file in this folder and in the folders below it. */
function markdownFiles(folder: string): string[] {
	return readdirSync(folder, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".md"))
		.map((name) => join(folder, name));
}

/** The TypeScript and shell files under `folder`, at any depth. */
function sourceFiles(folder: string): string[] {
	return readdirSync(folder, { recursive: true, encoding: "utf8" })
		.filter((name) => /\.(ts|sh)$/.test(name))
		.map((name) => join(folder, name));
}

/** The relative Markdown links of a text, without their #heading part. */
function relativeLinks(text: string): string[] {
	return [...text.matchAll(/\]\(([^)\s]+)\)/g)]
		.map((match) => match[1].split("#")[0])
		.filter((target) => target !== "" && !/^[a-z]+:/.test(target));
}

describe("ADR 0008: an Instance can take GitHub tokens, Sandboxes and dashboard sign-in from a Control plane", () => {
	it("exists, and each relative link in it leads to a file", () => {
		const text = adrText("0008");
		expect(text).toMatch(/^# An Instance can take GitHub tokens, Sandboxes and dashboard sign-in from a Control plane\n/);
		for (const target of relativeLinks(text)) expect(existsSync(resolve(ADR_DIR, target)), target).toBe(true);
	});

	it("links to the protocol of each seam", () => {
		const links = relativeLinks(adrText("0008"));
		expect(links).toContain("../hosting/token-broker.md");
		expect(links).toContain("../dashboard.md");
		expect(links).toContain("../steward/remote-sandbox-protocol.md");
	});

	it.each(["0003", "0004"])("is linked from ADR %s, which it amends", (number) => {
		const target = adrFile("0008");
		expect(target, "ADR 0008").toBeDefined();
		expect(relativeLinks(adrText(number))).toContain(target);
	});
});

describe("ADR 0009: a Repo config can set the setup script of its Steward Sandbox", () => {
	it("exists, and is linked from ADR 0005, which it amends", () => {
		const target = adrFile("0009");
		expect(target, "ADR 0009").toBeDefined();
		expect(adrText("0009")).toMatch(/^# A Repo config can set the setup script of its Steward Sandbox\n/);
		expect(relativeLinks(adrText("0005"))).toContain(target);
	});
});

describe("ADR 0010: the Instance runs on Bun", () => {
	it("exists, and is linked from ADR 0001, which it amends", () => {
		const target = adrFile("0010");
		expect(target, "ADR 0010").toBeDefined();
		expect(adrText("0010")).toMatch(/^# The Instance runs on Bun\n/);
		expect(relativeLinks(adrText("0001"))).toContain(target);
	});
});

describe("ADR 0011: Open Ship is an Alchemy program, and its Runs live on Rivet", () => {
	it("exists, each relative link in it leads to a file, and ADR 0001, which it replaces, links to it", () => {
		const target = adrFile("0011");
		expect(target, "ADR 0011").toBeDefined();
		const text = adrText("0011");
		expect(text).toMatch(/^# Open Ship is an Alchemy program, and its Runs live on Rivet\n/);
		for (const link of relativeLinks(text)) expect(existsSync(resolve(ADR_DIR, link)), link).toBe(true);
		expect(relativeLinks(adrText("0001"))).toContain(target);
	});

	it.each(["Q1", "Q2", "Q3", "Q4"])("records the decision %s of the gate", (question) => {
		expect(adrText("0011")).toContain(`- ${question}: `);
	});
});

describe("the glossary", () => {
	it.each(["Control plane", "Token broker", "Proxy sign-in", "Sandbox service", "Instance stack", "Rivet engine", "Instance", "Operator"])("defines %s, with an Avoid line", (term) => {
		const glossary = readFileSync(join(ROOT, "GLOSSARY.md"), "utf8");
		// A term entry: the bold term, one line of definition, then the Avoid line.
		const entry = new RegExp(`\\n\\*\\*${term}\\*\\*:\\n[^\\n_][^\\n]*\\n_Avoid_: [^\\n]+\\n`);
		expect(glossary).toMatch(entry);
	});

	it("keeps Control plane for the service of many teams: the README, the docs and the code name the Rivet part of a stack the Rivet engine", () => {
		const pages = [join(ROOT, "README.md"), join(ROOT, "CHANGELOG.md"), join(ROOT, "alchemy.run.ts"), ...markdownFiles(join(ROOT, "docs")), ...sourceFiles(join(ROOT, "src")), ...sourceFiles(join(ROOT, "scripts"))];
		const misuses = pages.flatMap((path) =>
			readFileSync(path, "utf8")
				.split("\n")
				.flatMap((line, index) => (/control plane|Rivet Control plane/.test(line) ? [`${relative(ROOT, path)}:${index + 1}`] : [])),
		);
		expect(misuses).toEqual([]);
	});
});

// docs/hosting/railway.md holds the Instance config that the Railway template gives OPEN_SHIP_CONFIG_YAML. The Operator
// copies it into the template by hand, so this page is the one source of it. The template form shows the variable in a
// one-line field, and an edit there drops each newline, so the config must be one line of YAML. After deploy, the
// Operator replaces that line with the same config in block style, which the page also shows, and adds settings to it.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { writeAppKeys } from "../src/forge/setup.ts";
import { parseInstanceConfig, savedGitHubApp } from "../src/instance-config/instance-config.ts";
import { CONVERSION } from "./harness/fake-github-api.ts";

const PAGE = join(import.meta.dirname, "..", "docs", "hosting", "railway.md");

/** The text of each fenced YAML block of the page, with the indent of its fence taken off. */
function yamlBlocks(markdown: string): string[] {
	return [...markdown.matchAll(/^( *)```ya?ml\n([\s\S]*?)^ *```$/gm)].map(([, indent, body]) =>
		body!.split("\n").map((line) => line.slice(indent!.length)).join("\n").replace(/\n$/, ""),
	);
}

describe("The Instance config of the Railway template", () => {
	let dataDir: string;
	beforeAll(async () => {
		dataDir = await mkdtemp(join(tmpdir(), "open-ship-railway-"));
	});
	afterAll(() => rm(dataDir, { recursive: true, force: true }));

	it("is one line of YAML, and after setup it is a valid Instance config with the GitHub App from the data folder", async () => {
		const blocks = yamlBlocks(await readFile(PAGE, "utf8"));
		expect(blocks, "docs/hosting/railway.md has the one-line config and its block form").toHaveLength(2);
		const line = blocks[0]!;
		expect(line).not.toContain("\n");

		// The template sets data_dir /data, the volume. Here the data folder is a temporary one, with the app that setup wrote.
		const text = line.replace("data_dir: /data", `data_dir: ${dataDir}`);
		expect(text).not.toBe(line);
		await writeAppKeys(dataDir, CONVERSION);
		const savedApp = await savedGitHubApp(parse(text), dataDir);
		const config = parseInstanceConfig(text, { ANTHROPIC_API_KEY: "sk-ant-test", E2B_API_KEY: "e2b-test" }, { savedApp });

		expect(config.github).toMatchObject({ appId: String(CONVERSION.id), webhookSecret: CONVERSION.webhook_secret });
		expect(config.server).toEqual({ host: "0.0.0.0", port: 3000 });
		expect(config.repos).toEqual(["acme/app"]);
		expect(config.modelRoles.get("lens")).toMatchObject({ provider: "anthropic", model: "claude-haiku-4-5", credential: "anthropic" });
		expect(config.repoDefaults).toBeDefined();
		expect(config.sandbox.backend).toBe("e2b");
	});

	it("has a block form, with one key on each line, that is the same Instance config as the one line", async () => {
		const [line, block] = yamlBlocks(await readFile(PAGE, "utf8")) as [string, string];
		expect(block.split("\n").length).toBeGreaterThan(1);
		expect(block).not.toMatch(/[{[]/);
		expect(parse(block)).toEqual(parse(line));

		const env = { ANTHROPIC_API_KEY: "sk-ant-test", E2B_API_KEY: "e2b-test" };
		const instanceConfig = async (text: string) => {
			const withDataDir = text.replace("data_dir: /data", `data_dir: ${dataDir}`);
			expect(withDataDir).not.toBe(text);
			await writeAppKeys(dataDir, CONVERSION);
			const savedApp = await savedGitHubApp(parse(withDataDir), dataDir);
			return parseInstanceConfig(withDataDir, env, { savedApp });
		};
		expect(await instanceConfig(block)).toEqual(await instanceConfig(line));
	});
});

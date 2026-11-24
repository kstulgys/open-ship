import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

function serveConfig(dataDir: string): Record<string, unknown> {
	return {
		data_dir: dataDir,
		server: { host: "127.0.0.1", port: 0 },
		github: { app_id: 1, private_key_env: "GITHUB_APP_PRIVATE_KEY", webhook_secret_env: "GITHUB_WEBHOOK_SECRET" },
		credentials: { anthropic: { type: "api_key", env: "ANTHROPIC_API_KEY" } },
		model_roles: { lens: { provider: "anthropic", model: "claude-haiku-4-5", credential: "anthropic" } },
		repos: ["acme/app"],
	};
}

const SERVE_ENV = {
	PATH: process.env.PATH ?? "",
	GITHUB_APP_PRIVATE_KEY: "not-a-real-key",
	GITHUB_WEBHOOK_SECRET: "cli-secret",
	ANTHROPIC_API_KEY: "sk-test",
};

describe("open-ship serve", () => {
	let folder: string | undefined;
	let child: ChildProcess | undefined;
	afterEach(async () => {
		child?.kill("SIGKILL");
		child = undefined;
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
	});

	/** Write an Instance config with a data folder inside a temporary folder; return its path. */
	async function writeConfig(): Promise<string> {
		folder = await mkdtemp(join(tmpdir(), "open-ship-cli-"));
		const path = join(folder, "open-ship.yml");
		await writeFile(path, stringify(serveConfig(join(folder, "data"))));
		return path;
	}

	function serve(configPath: string, env: Record<string, string>) {
		child = spawn(process.execPath, [CLI, "serve", "--config", configPath], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout!.on("data", (d) => (stdout += d));
		child.stderr!.on("data", (d) => (stderr += d));
		const exited = new Promise<number | null>((resolve) => child!.on("exit", (code) => resolve(code)));
		return { exited, output: () => ({ stdout, stderr }) };
	}

	it("stops with a clear error and exit code 1 when the Instance config is invalid", async () => {
		const configPath = await writeConfig();
		const { ANTHROPIC_API_KEY: _, ...env } = SERVE_ENV;

		const run = serve(configPath, env);
		const code = await run.exited;

		expect(code).toBe(1);
		expect(run.output().stderr).toContain(`Invalid Instance config ${configPath}:`);
		expect(run.output().stderr).toContain("credentials.anthropic.env: the environment variable ANTHROPIC_API_KEY is not set");
	});

	it("serves webhooks with a valid Instance config and stops on SIGTERM", async () => {
		const configPath = await writeConfig();

		const run = serve(configPath, SERVE_ENV);
		const url = await new Promise<string>((resolve, reject) => {
			const timer = setInterval(() => {
				const match = /listening on (http:\/\/\S+)/.exec(run.output().stdout);
				if (match) {
					clearInterval(timer);
					resolve(match[1]!);
				}
			}, 20);
			run.exited.then((code) => {
				clearInterval(timer);
				reject(new Error(`serve exited with ${code}: ${run.output().stderr}`));
			});
		});
		const response = await fetch(new URL("/webhooks/github", url), {
			method: "POST",
			headers: { "x-github-event": "ping", "x-github-delivery": "d1", "x-hub-signature-256": "sha256=00" },
			body: "{}",
		});
		child!.kill("SIGTERM");

		expect(response.status).toBe(401);
		expect(await run.exited).toBe(0);
	});
});

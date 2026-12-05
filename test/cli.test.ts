import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { OpenAICompatibleServer } from "./harness/openai-compatible-server.ts";
import { loadInstanceConfig } from "../src/instance-config/instance-config.ts";
import { CONVERSION, FakeGitHubApi, readSetupPage } from "./harness/fake-github-api.ts";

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

/** An Instance stack that `serve` reaches only for a Run: nothing listens there, and no case starts a Run. */
const STACK_ENV = {
	RIVET_ENDPOINT: "http://127.0.0.1:9",
	RIVET_TOKEN: "rivet-test-token",
	RIVET_NAMESPACE: "open-ship",
	RIVET_POOL: "default",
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
	async function writeConfig(sandbox?: Record<string, unknown>): Promise<string> {
		folder = await mkdtemp(join(tmpdir(), "open-ship-cli-"));
		const path = join(folder, "open-ship.yml");
		await writeFile(path, stringify({ ...serveConfig(join(folder, "data")), ...(sandbox && { sandbox }) }));
		return path;
	}

	function serve(configPath: string, env: Record<string, string>, stack: Record<string, string> = STACK_ENV) {
		child = spawn(process.execPath, [CLI, "serve", "--config", configPath], { env: { ...env, ...stack }, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout!.on("data", (d) => (stdout += d));
		child.stderr!.on("data", (d) => (stderr += d));
		const exited = new Promise<number | null>((resolve) => child!.on("exit", (code) => resolve(code)));
		return { exited, output: () => ({ stdout, stderr }) };
	}

	it("stops with the same error from OPEN_SHIP_CONFIG_YAML as from an invalid file, and ignores the file", async () => {
		const configPath = await writeConfig();
		const invalid = serveConfig(join(folder!, "data"));
		invalid.credentials = { anthropic: { type: "api_key", env: "MISSING_API_KEY" } };

		const run = serve(configPath, { ...SERVE_ENV, OPEN_SHIP_CONFIG_YAML: stringify(invalid) });
		const code = await run.exited;

		expect(code).toBe(1);
		expect(run.output().stderr).toContain("Invalid Instance config OPEN_SHIP_CONFIG_YAML:");
		expect(run.output().stderr).toContain("credentials.anthropic.env: the environment variable MISSING_API_KEY is not set");
	});

	it("stops with a clear error and exit code 1 when the Instance config is invalid", async () => {
		const configPath = await writeConfig();
		const { ANTHROPIC_API_KEY: _, ...env } = SERVE_ENV;

		const run = serve(configPath, env);
		const code = await run.exited;

		expect(code).toBe(1);
		expect(run.output().stderr).toContain(`Invalid Instance config ${configPath}:`);
		expect(run.output().stderr).toContain("credentials.anthropic.env: the environment variable ANTHROPIC_API_KEY is not set");
	});

	it("stops with exit code 1 and names the variables of the Instance stack when RIVET_ENDPOINT is not set", async () => {
		const configPath = await writeConfig();

		const run = serve(configPath, SERVE_ENV, {});
		const code = await run.exited;

		expect(code).toBe(1);
		expect(run.output().stderr).toContain("serve needs the Instance stack: set RIVET_ENDPOINT, RIVET_TOKEN, RIVET_NAMESPACE and RIVET_POOL");
	});

	it("warns at start that the local Sandbox can read the data folder and the GitHub App key", async () => {
		const configPath = await writeConfig({ backend: "local", allow_unsafe_local: true });

		const run = serve(configPath, SERVE_ENV);
		await new Promise<void>((resolve, reject) => {
			const timer = setInterval(() => {
				if (/listening on/.test(run.output().stdout)) {
					clearInterval(timer);
					resolve();
				}
			}, 20);
			run.exited.then((code) => {
				clearInterval(timer);
				reject(new Error(`serve exited with ${code}: ${run.output().stderr}`));
			});
		});
		child!.kill("SIGTERM");
		await run.exited;

		expect(run.output().stderr).toContain("WARNING: sandbox.backend is local");
		expect(run.output().stderr).toContain("can read the data folder");
		expect(run.output().stderr).toContain("GitHub App private key");
		expect(run.output().stderr).toContain("WARNING: The local backend does not run on an Instance stack.");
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

/** Run the CLI to its end with `input` on stdin. */
function runCli(args: string[], env: Record<string, string>, input = ""): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const run = spawn(process.execPath, [CLI, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		run.stdout.on("data", (d) => (stdout += d));
		run.stderr.on("data", (d) => (stderr += d));
		run.on("exit", (code) => resolve({ code, stdout, stderr }));
		run.stdin.end(input);
	});
}

describe("open-ship check-config", () => {
	let folder: string | undefined;
	let modelServer: OpenAICompatibleServer | undefined;
	afterEach(async () => {
		await modelServer?.close();
		modelServer = undefined;
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
	});

	async function writeConfig(edit: (config: Record<string, any>) => void): Promise<string> {
		folder = await mkdtemp(join(tmpdir(), "open-ship-cli-"));
		const config = serveConfig(join(folder, "data"));
		edit(config);
		const path = join(folder, "open-ship.yml");
		await writeFile(path, stringify(config));
		return path;
	}

	it("prints each Credential as working or failing and exits 1 when one fails", async () => {
		modelServer = new OpenAICompatibleServer();
		const baseUrl = await modelServer.start();
		const configPath = await writeConfig((c) => {
			c.credentials = {
				local: { type: "api_key", env: "LOCAL_MODEL_KEY" },
				down: { type: "api_key", env: "DOWN_MODEL_KEY" },
			};
			c.providers = {
				local: { base_url: baseUrl, api: "openai-completions" },
				down: { base_url: "http://127.0.0.1:9/v1", api: "openai-completions" },
			};
			c.model_roles = {
				lens: { provider: "local", model: "llama3.1:8b", credential: "local" },
				verifier: { provider: "down", model: "llama3.1:70b", credential: "down" },
			};
		});

		const run = await runCli(["check-config", "--config", configPath, "--skip-sandbox"], {
			...SERVE_ENV,
			LOCAL_MODEL_KEY: "local-secret",
			DOWN_MODEL_KEY: "down-secret",
		});

		expect(run.stdout).toContain(`Instance config ${configPath} is valid.`);
		expect(run.stdout).toContain("Credential local (api_key) on local/llama3.1:8b: working");
		expect(run.stdout).toMatch(/Credential down \(api_key\) on down\/llama3\.1:70b: failing: \S+/);
		expect(run.code).toBe(1);
		expect(modelServer.requests).toMatchObject([{ authorization: "Bearer local-secret", body: { model: "llama3.1:8b" } }]);
	});

	it("exits 0 when every Credential works", async () => {
		modelServer = new OpenAICompatibleServer();
		const baseUrl = await modelServer.start();
		const configPath = await writeConfig((c) => {
			c.credentials = { local: { type: "api_key", env: "LOCAL_MODEL_KEY" } };
			c.providers = { local: { base_url: baseUrl, api: "openai-completions" } };
			c.model_roles = { lens: { provider: "local", model: "llama3.1:8b", credential: "local" } };
		});

		const run = await runCli(["check-config", "--config", configPath, "--skip-sandbox"], { ...SERVE_ENV, LOCAL_MODEL_KEY: "k" });

		expect(run.stdout).toContain("Credential local (api_key) on local/llama3.1:8b: working");
		expect(run.stdout).toContain("Sandbox backend docker: not checked (--skip-sandbox)");
		expect(run.code).toBe(0);
	});

	it("lists config errors and exits 1 for an invalid Instance config", async () => {
		const configPath = await writeConfig((c) => (c.model_roles.lens.thinking = "very"));

		const run = await runCli(["check-config", "--config", configPath], SERVE_ENV);

		expect(run.code).toBe(1);
		expect(run.stderr).toContain("model_roles.lens.thinking: must be one of");
	});

	it("reads OPEN_SHIP_CONFIG_YAML in place of the config file, with the same errors for an invalid config", async () => {
		const configPath = await writeConfig(() => {});
		const invalid = serveConfig(join(folder!, "data"));
		(invalid.model_roles as Record<string, any>).lens.thinking = "very";

		const run = await runCli(["check-config", "--config", configPath], { ...SERVE_ENV, OPEN_SHIP_CONFIG_YAML: stringify(invalid) });
		const broken = await runCli(["check-config"], { ...SERVE_ENV, OPEN_SHIP_CONFIG_YAML: "data_dir: [unclosed\n" });

		expect(run.code).toBe(1);
		expect(run.stderr).toContain("Invalid Instance config OPEN_SHIP_CONFIG_YAML:\n");
		expect(run.stderr).toContain("model_roles.lens.thinking: must be one of");
		expect(broken.code).toBe(1);
		expect(broken.stderr).toContain("Invalid Instance config OPEN_SHIP_CONFIG_YAML:\n  - not valid YAML: ");
	});
});

describe("open-ship login", () => {
	let folder: string | undefined;
	afterEach(async () => {
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
	});

	async function writeConfig(): Promise<string> {
		folder = await mkdtemp(join(tmpdir(), "open-ship-cli-"));
		const path = join(folder, "open-ship.yml");
		await writeFile(path, stringify(serveConfig(join(folder, "data"))));
		return path;
	}

	it("says which variable is missing when the sign-in key is not set", async () => {
		const configPath = await writeConfig();

		const run = await runCli(["login", "anthropic", "--config", configPath], SERVE_ENV);

		expect(run.code).toBe(1);
		expect(run.stderr).toContain("The environment variable OPEN_SHIP_SIGN_IN_KEY is not set");
	});

	it("refuses an unknown provider", async () => {
		const configPath = await writeConfig();

		const run = await runCli(["login", "no-such-provider", "--config", configPath], {
			...SERVE_ENV,
			OPEN_SHIP_SIGN_IN_KEY: "k",
		});

		expect(run.code).toBe(1);
		expect(run.stderr).toContain("Unknown provider: no-such-provider");
	});

	// test/rivet-import.test.ts runs the sign-in flow on an Instance stack.
	it("names the variables of the Instance stack when RIVET_ENDPOINT is not set, and starts no sign-in", async () => {
		const configPath = await writeConfig();

		const run = await runCli(["login", "anthropic", "--config", configPath], { ...SERVE_ENV, OPEN_SHIP_SIGN_IN_KEY: "k" }, "copy_code\n");

		expect(run.code).toBe(1);
		expect(run.stderr).toContain("login stores the Subscription sign-in in the Instance aggregate of the Instance stack");
		expect(run.stderr).toContain("RIVET_ENDPOINT, RIVET_TOKEN, RIVET_NAMESPACE and RIVET_POOL");
		expect(run.stdout).not.toContain("Open this URL in a browser");
	});
});

describe("open-ship personal-sign-ins", () => {
	let folder: string | undefined;
	afterEach(async () => {
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
	});

	async function writeConfig(): Promise<string> {
		folder = await mkdtemp(join(tmpdir(), "open-ship-cli-"));
		const path = join(folder, "open-ship.yml");
		await writeFile(path, stringify(serveConfig(join(folder, "data"))));
		return path;
	}

	it("lists no sign-in on a new data volume", async () => {
		const configPath = await writeConfig();

		const run = await runCli(["personal-sign-ins", "list", "--config", configPath], { ...SERVE_ENV, OPEN_SHIP_SIGN_IN_KEY: "k" });

		expect(run.stdout).toBe("No Member has a Personal sign-in.\n");
		expect(run.code).toBe(0);
	});

	it("exits 1 with a message when remove names a login with no sign-in", async () => {
		const configPath = await writeConfig();

		const run = await runCli(["personal-sign-ins", "remove", "carol", "--config", configPath], {
			...SERVE_ENV,
			OPEN_SHIP_SIGN_IN_KEY: "k",
		});

		expect(run.stderr).toBe("No Personal sign-in for carol.\n");
		expect(run.code).toBe(1);
	});

	it("says which variable is missing when the sign-in key is not set", async () => {
		const configPath = await writeConfig();

		const run = await runCli(["personal-sign-ins", "list", "--config", configPath], SERVE_ENV);

		expect(run.stderr).toContain("The environment variable OPEN_SHIP_SIGN_IN_KEY is not set");
		expect(run.code).toBe(1);
	});

	it("prints the usage and exits 1 without a subcommand, or without the login of remove", async () => {
		const configPath = await writeConfig();

		for (const args of [["personal-sign-ins"], ["personal-sign-ins", "remove"], ["personal-sign-ins", "add", "x"]]) {
			const run = await runCli([...args, "--config", configPath], { ...SERVE_ENV, OPEN_SHIP_SIGN_IN_KEY: "k" });
			expect(run.stderr).toContain("Usage: open-ship personal-sign-ins list | remove <login> [--config <path>]");
			expect(run.code).toBe(1);
		}
	});
});

describe("open-ship setup", () => {
	let folder: string | undefined;
	let child: ChildProcess | undefined;
	const api = new FakeGitHubApi();
	afterEach(async () => {
		child?.kill("SIGKILL");
		child = undefined;
		await api.stop();
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
	});

	function setup(args: string[]) {
		child = spawn(process.execPath, [CLI, "setup", ...args], {
			env: { PATH: process.env.PATH ?? "" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout!.on("data", (d) => (stdout += d));
		child.stderr!.on("data", (d) => (stderr += d));
		const exited = new Promise<number | null>((resolve) => child!.on("exit", (code) => resolve(code)));
		return { exited, output: () => ({ stdout, stderr }) };
	}

	it("refuses to run when OPEN_SHIP_CONFIG_YAML holds the Instance config, and names the github lines to add", async () => {
		const run = await runCli(["setup", "--url", "https://open-ship.example.com", "--port", "0"], {
			PATH: process.env.PATH ?? "",
			OPEN_SHIP_CONFIG_YAML: stringify(serveConfig("/data")),
		});

		expect(run.code).toBe(1);
		expect(run.stderr).toContain("OPEN_SHIP_CONFIG_YAML");
		expect(run.stderr).toContain(
			"github:\n  app_id: <app ID>\n  private_key_env: GITHUB_APP_PRIVATE_KEY\n  webhook_secret_env: GITHUB_WEBHOOK_SECRET\n",
		);
	});

	it("stops with exit code 1 when the public URL is missing", async () => {
		const run = setup([]);

		expect(await run.exited).toBe(1);
		expect(run.output().stderr).toContain("--url");
	});

	it("creates the GitHub App, writes the Instance config and prints the install link", async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-cli-"));
		const configPath = join(folder, "open-ship.yml");
		await writeFile(configPath, stringify(serveConfig(join(folder, "data"))));
		await api.start();

		const run = setup(["--url", "https://open-ship.example.com", "--config", configPath, "--api-url", api.url, "--port", "0"]);
		const pageUrl = await new Promise<string>((resolve, reject) => {
			const timer = setInterval(() => {
				const match = /Open (http:\/\/localhost:\d+)/.exec(run.output().stdout);
				if (match) {
					clearInterval(timer);
					resolve(match[1]!);
				}
			}, 20);
			run.exited.then((code) => {
				clearInterval(timer);
				reject(new Error(`setup exited with ${code}: ${run.output().stderr}`));
			});
		});
		const { action } = await readSetupPage(pageUrl);
		await fetch(`${pageUrl}/callback?code=c0de&state=${new URL(action).searchParams.get("state")}`);

		expect(await run.exited).toBe(0);
		expect(run.output().stdout).toContain(`${CONVERSION.html_url}/installations/new`);
		const config = await loadInstanceConfig(configPath, { ANTHROPIC_API_KEY: "sk-test" });
		expect(config.github).toMatchObject({ appId: "4242", webhookSecret: CONVERSION.webhook_secret });
	});
});

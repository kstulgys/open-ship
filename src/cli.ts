#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// The open-ship command line. Commands: serve, setup, login, check-config.
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { parseArgs } from "node:util";
import { createGitHubForge } from "./forge/github.ts";
import { startSetup } from "./forge/setup.ts";
import { InstanceConfigError, loadInstanceConfig } from "./instance-config/instance-config.ts";
import { bootInstance } from "./instance.ts";
import { type AuthInteraction, type AuthPrompt, checkCredentials, LoginError, signIn } from "./models/models.ts";

const USAGE = `Usage: open-ship <command> [options]

Commands:
  serve [--config <path>]   Start the Instance.
  setup --url <public URL> [--org <org>] [--name <app name>] [--config <path>]
        [--github-url <url>] [--api-url <url>] [--host <host>] [--port <port>]
                            Create the GitHub App from a manifest and write its ID and keys for the Instance config.
                            Open the printed local page in a browser. --github-url is for GitHub Enterprise Server.
  login <provider> [--config <path>]
                            Sign in to a model subscription (anthropic, openai-codex, github-copilot, openrouter)
                            and store the sign-in, encrypted, in the data folder.
  check-config [--config <path>]
                            Validate the Instance config and make one test call per Credential.

The config path defaults to $OPEN_SHIP_CONFIG or ./open-ship.yml.
`;

function configPathOf(args: string[]): { configPath: string; positionals: string[] } {
	const { values, positionals } = parseArgs({
		args,
		options: { config: { type: "string", short: "c" } },
		allowPositionals: true,
	});
	return { configPath: values.config ?? process.env.OPEN_SHIP_CONFIG ?? "open-ship.yml", positionals };
}

async function login(args: string[]): Promise<number> {
	const { configPath, positionals } = configPathOf(args);
	const [provider] = positionals;
	if (!provider || positionals.length > 1) {
		console.error(`Usage: open-ship login <provider> [--config <path>]\n\n${USAGE}`);
		return 1;
	}
	const rl = createInterface({ input: process.stdin, terminal: false });
	// Listen at once: piped answers can arrive while the config loads.
	const interaction = terminalInteraction(rl);
	try {
		const config = await loadInstanceConfig(configPath, process.env);
		const { file } = await signIn(config, provider, interaction, { source: configPath });
		console.log(`Stored the Subscription sign-in for ${provider} in ${file}.`);
		console.log(`Name it in the Instance config:\n\ncredentials:\n  ${provider}:\n    type: subscription\n    provider: ${provider}`);
		return 0;
	} catch (error) {
		if (error instanceof InstanceConfigError || error instanceof LoginError) {
			console.error(error.message);
			return 1;
		}
		throw error;
	} finally {
		rl.close();
	}
}

/**
 * Answers typed on the terminal or piped in. Lines that arrive before a question are kept for the next one, so
 * `printf '2\\n<code>\\n' | open-ship login anthropic` works too.
 */
function lineReader(rl: Interface) {
	const lines: string[] = [];
	const waiting: { resolve: (line: string) => void; reject: (error: Error) => void }[] = [];
	let closed = false;
	rl.on("line", (line) => {
		const next = waiting.shift();
		if (next) next.resolve(line);
		else lines.push(line);
	});
	rl.on("close", () => {
		closed = true;
		for (const next of waiting.splice(0)) next.reject(new LoginError("Login stopped: the input ended before an answer."));
	});
	return (question: string, signal?: AbortSignal): Promise<string> => {
		process.stdout.write(question);
		const line = lines.shift();
		if (line !== undefined) return Promise.resolve(line);
		if (closed) return Promise.reject(new LoginError("Login stopped: the input ended before an answer."));
		return new Promise((resolve, reject) => {
			const entry = { resolve, reject };
			waiting.push(entry);
			signal?.addEventListener(
				"abort",
				() => {
					const index = waiting.indexOf(entry);
					if (index >= 0) waiting.splice(index, 1);
					reject(signal.reason);
				},
				{ once: true },
			);
		});
	};
}

/** Login prompts and notices on the terminal. */
function terminalInteraction(rl: Interface): AuthInteraction {
	const read = lineReader(rl);
	const ask = (prompt: AuthPrompt, question: string) => read(question, prompt.signal);
	return {
		async prompt(prompt) {
			if (prompt.type !== "select") return (await ask(prompt, `${prompt.message.replace(/:\s*$/, "")}: `)).trim();
			console.log(prompt.message);
			prompt.options.forEach((option, index) => {
				console.log(`  ${index + 1}) ${option.label}${option.description ? ` - ${option.description}` : ""}`);
			});
			for (;;) {
				const answer = (await ask(prompt, `Choose 1-${prompt.options.length}: `)).trim();
				const option = prompt.options[Number(answer) - 1] ?? prompt.options.find((o) => o.id === answer);
				if (option) return option.id;
			}
		},
		notify(event) {
			switch (event.type) {
				case "auth_url":
					console.log(`Open this URL in a browser:\n\n  ${event.url}\n`);
					if (event.instructions) console.log(event.instructions);
					break;
				case "device_code":
					console.log(`Open ${event.verificationUri} and enter the code ${event.userCode}`);
					break;
				case "info":
				case "progress":
					console.log(event.message);
					break;
			}
		},
	};
}

async function checkConfig(args: string[]): Promise<number> {
	const { configPath } = configPathOf(args);
	try {
		const config = await loadInstanceConfig(configPath, process.env);
		const report = await checkCredentials(config, { source: configPath });
		console.log(`Instance config ${configPath} is valid.`);
		for (const check of report) {
			const name = `Credential ${check.credential} (${check.type})`;
			if (check.status === "unused") console.log(`${name}: unused, no Model role names it`);
			else if (check.status === "working") console.log(`${name} on ${check.model}: working`);
			else console.log(`${name} on ${check.model}: failing: ${check.error}`);
		}
		return report.some((c) => c.status === "failing") ? 1 : 0;
	} catch (error) {
		if (error instanceof InstanceConfigError) {
			console.error(error.message);
			return 1;
		}
		throw error;
	}
}

async function serve(args: string[]): Promise<number> {
	const { values } = parseArgs({ args, options: { config: { type: "string", short: "c" } } });
	const configPath = values.config ?? process.env.OPEN_SHIP_CONFIG ?? "open-ship.yml";
	let instance: Awaited<ReturnType<typeof bootInstance>>;
	try {
		instance = await bootInstance({ configPath, env: process.env, forge: (config) => createGitHubForge(config.github, { gitDir: join(config.dataDir, "forge-git"), tempDir: join(config.dataDir, "tmp") }),
		});
	} catch (error) {
		if (error instanceof InstanceConfigError) {
			console.error(error.message);
			return 1;
		}
		throw error;
	}
	console.log(`Open Ship listening on ${instance.url}`);
	await new Promise<void>((resolve) => {
		const stop = () => resolve();
		process.once("SIGTERM", stop);
		process.once("SIGINT", stop);
	});
	await instance.close();
	return 0;
}

async function setup(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			url: { type: "string" },
			config: { type: "string", short: "c" },
			org: { type: "string" },
			name: { type: "string" },
			"github-url": { type: "string" },
			"api-url": { type: "string" },
			host: { type: "string" },
			port: { type: "string" },
		},
	});
	if (!values.url || !URL.canParse(values.url)) {
		console.error(`setup needs --url <public URL of the Instance>, such as --url https://open-ship.example.com\n\n${USAGE}`);
		return 1;
	}
	const port = Number(values.port ?? 3000);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		console.error(`--port must be a port number, not ${values.port}`);
		return 1;
	}
	const session = await startSetup({
		publicUrl: values.url,
		configPath: values.config ?? process.env.OPEN_SHIP_CONFIG ?? "open-ship.yml",
		org: values.org,
		name: values.name,
		githubUrl: values["github-url"],
		apiUrl: values["api-url"],
		host: values.host,
		port,
	});
	console.log(`Open ${session.url} in a browser to create the GitHub App.`);
	try {
		const app = await session.done;
		console.log(`Created the GitHub App ${app.slug} (app ID ${app.appId}).`);
		console.log(`Install it on the Repos that Open Ship serves: ${app.installUrl}`);
		return 0;
	} catch (error) {
		console.error(`Setup failed: ${(error as Error).message}`);
		return 1;
	} finally {
		await session.close();
	}
}

async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	switch (command) {
		case "serve":
			return serve(rest);
		case "login":
			return login(rest);
		case "check-config":
			return checkConfig(rest);
		case "setup":
			return setup(rest);
		case undefined:
		case "help":
		case "--help":
		case "-h":
			console.log(USAGE);
			return command === undefined ? 1 : 0;
		default:
			console.error(`Unknown command: ${command}\n\n${USAGE}`);
			return 1;
	}
}

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error) => {
		console.error(error);
		process.exit(1);
	},
);

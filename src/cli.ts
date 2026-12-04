#!/usr/bin/env bun
// The open-ship command line. Commands: serve, setup, login, check-config, personal-sign-ins, import-0.3.
import { resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { parseArgs } from "node:util";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { startSetup } from "./forge/setup.ts";
import { readSetupState } from "./forge/setup-page.ts";
import {
	CONFIG_YAML_ENV,
	configFromEnv,
	type InstanceConfig,
	InstanceConfigError,
	instanceConfigSource,
	loadInstanceConfig,
} from "./instance-config/instance-config.ts";
import { type AuthInteraction, type AuthPrompt, LoginError, signIn } from "./models/models.ts";
import {
	checkConfigCommand,
	type CommandOutput,
	listPersonalSignInsCommand,
	removePersonalSignInCommand,
} from "./operator-commands.ts";
import { importDataFolder } from "./program/import-0-3.ts";
import { SELF_HOSTED } from "./program/instance-id.ts";
import { type ProgramServer, serveProgram } from "./program/serve.ts";
import type { SignInCommand } from "./program/sign-in-commands.ts";

const USAGE = `Usage: open-ship <command> [options]

Commands:
  serve [--config <path>]   Serve the HTTP API of the Instance (webhooks, the health check, the setup page and the
                            dashboard) on server.host and server.port, for the Instance on the Instance stack at
                            RIVET_ENDPOINT, with RIVET_TOKEN, RIVET_NAMESPACE and RIVET_POOL. When the Instance
                            config does not exist or sets no github.app_id, serve starts in setup state and logs
                            the URL of the setup page, which creates the GitHub App.
  setup --url <public URL> [--org <org>] [--name <app name>] [--config <path>]
        [--github-url <url>] [--api-url <url>] [--host <host>] [--port <port>]
                            Create the GitHub App from a manifest and write its ID and keys for the Instance config.
                            Open the printed local page in a browser. --github-url is for GitHub Enterprise Server.
  login <provider> [--config <path>]
                            Sign in to a model subscription and store the sign-in, encrypted, in the data folder.
                            The maintainers tested anthropic, openai-codex, github-copilot and openrouter. The
                            other OAuth providers of pi-ai also work.
  check-config [--config <path>] [--skip-sandbox]
                            Validate the Instance config and make one test call per Credential. Print the
                            Personal sign-in settings, with no call on a Personal sign-in. Start one Sandbox,
                            run git --version in it and remove it; --skip-sandbox leaves this step out.
  personal-sign-ins list [--config <path>]
                            List the Personal sign-ins of the Members: login, provider, time of connection, state.
  personal-sign-ins remove <login> [--config <path>]
                            Delete the Personal sign-in of a Member. When RIVET_ENDPOINT is set, both commands
                            use the Instance on the Instance stack, as import-0.3 does; else the data folder.
  import-0.3 <data folder> [--config <path>]
                            Import the Personal sign-ins and the Spend of the current month (UTC) from the data
                            folder of a 0.3 Instance into the Instance on the Instance stack. Run history, Findings
                            records and sleeping Runs are not imported. A second run imports nothing again. The
                            command reaches the Instance stack at RIVET_ENDPOINT, with RIVET_TOKEN, RIVET_NAMESPACE
                            and RIVET_POOL.

The config path defaults to $OPEN_SHIP_CONFIG or ./open-ship.yml. When $OPEN_SHIP_CONFIG_YAML is set, the commands
read the Instance config from it and not from a file, and setup does not run.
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
		// With an Instance stack, the device ID of the Instance is in its Instance aggregate, the same on each node.
		const deviceId =
			process.env.RIVET_ENDPOINT === undefined
				? undefined
				: await onInstanceStack(configPath, async () => (await import("./program/sign-in-commands.ts")).instanceDeviceId(SELF_HOSTED));
		const { file } = await signIn(config, provider, interaction, { source: configPath, ...(deviceId !== undefined && { deviceId: async () => deviceId }) });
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
	const { values } = parseArgs({ args, options: { config: { type: "string", short: "c" }, "skip-sandbox": { type: "boolean" } } });
	const configPath = values.config ?? process.env.OPEN_SHIP_CONFIG ?? "open-ship.yml";
	return runCommand(configPath, (config) =>
		checkConfigCommand(config, instanceConfigSource(configPath, process.env), { skipSandbox: values["skip-sandbox"] }),
	);
}

const PERSONAL_SIGN_INS_USAGE = "Usage: open-ship personal-sign-ins list | remove <login> [--config <path>]";

async function personalSignIns(args: string[]): Promise<number> {
	const { configPath, positionals } = configPathOf(args);
	const [action, login, ...rest] = positionals;
	const command: SignInCommand | undefined =
		action === "list" && login === undefined ? { action } : action === "remove" && login !== undefined && rest.length === 0 ? { action, login } : undefined;
	if (command === undefined) {
		console.error(`${PERSONAL_SIGN_INS_USAGE}\n\n${USAGE}`);
		return 1;
	}
	// With an Instance stack, the Personal sign-ins are in the Instance aggregate; without one, in the data folder.
	if (process.env.RIVET_ENDPOINT !== undefined) {
		return runCommand(configPath, (config) => onInstanceStack(configPath, async () => {
			const { personalSignInsCommand } = await import("./program/sign-in-commands.ts");
			return personalSignInsCommand({ instance: SELF_HOSTED, config, command });
		}));
	}
	return runCommand(configPath, (config) => (command.action === "list" ? listPersonalSignInsCommand(config) : removePersonalSignInCommand(config, command.login)));
}

const IMPORT_USAGE = "Usage: open-ship import-0.3 <data folder of the 0.3 Instance> [--config <path>]";

async function importFrom03(args: string[]): Promise<number> {
	const { configPath, positionals } = configPathOf(args);
	const [folder, ...rest] = positionals;
	if (folder === undefined || rest.length > 0) {
		console.error(`${IMPORT_USAGE}\n\n${USAGE}`);
		return 1;
	}
	return runCommand(configPath, (config) =>
		onInstanceStack(configPath, async () => importDataFolder({ folder: resolve(folder), instance: SELF_HOSTED, config, now: () => new Date() })),
	);
}

/**
 * Run `command` on the Instance stack at RIVET_ENDPOINT: the Instance program reaches its Durable Objects through the
 * gateway of the stack.
 */
async function onInstanceStack<A>(configPath: string, command: () => Promise<Effect.Effect<A, unknown, any>>): Promise<A> {
	// Loaded only here: this process enters Alchemy's runtime phase, where Durable Objects bind.
	await import("./program/runtime-phase.ts");
	const { gatewayRuntime, rivetProgram } = await import("./program/rivet-program.ts");
	const runtime = gatewayRuntime(process.env);
	const program = rivetProgram({ configPath, env: process.env, log: (message) => console.error(message) }).pipe(Layer.provide(runtime));
	const effect = await command();
	// The object host asks for the deploy providers in its type only: a caller deploys nothing.
	return Effect.runPromise(effect.pipe(Effect.provide(Layer.merge(program, runtime))) as Effect.Effect<A, unknown>);
}

/** Load the Instance config, run `command` on it and print what it gives. */
async function runCommand(configPath: string, command: (config: InstanceConfig) => Promise<CommandOutput>): Promise<number> {
	let config: InstanceConfig;
	try {
		config = await loadInstanceConfig(configPath, process.env);
	} catch (error) {
		if (error instanceof InstanceConfigError) {
			console.error(error.message);
			return 1;
		}
		throw error;
	}
	const output = await command(config);
	process.stdout.write(output.stdout);
	process.stderr.write(output.stderr);
	return output.code;
}

/** What `serve` prints when no Instance stack is named. */
const SERVE_WITHOUT_STACK = `serve needs the Instance stack: set RIVET_ENDPOINT, RIVET_TOKEN, RIVET_NAMESPACE and RIVET_POOL to its control plane.
To create an Instance stack, run: bun alchemy deploy --stage <stage>`;

async function serve(args: string[]): Promise<number> {
	const { values } = parseArgs({ args, options: { config: { type: "string", short: "c" } } });
	const configPath = values.config ?? process.env.OPEN_SHIP_CONFIG ?? "open-ship.yml";
	let server: ProgramServer;
	try {
		// Setup state has no complete Instance config, so the address comes from the setup state settings first.
		const address = (await readSetupState(configPath, process.env)) ?? (await loadInstanceConfig(configPath, process.env)).server;
		if (process.env.RIVET_ENDPOINT === undefined) {
			console.error(SERVE_WITHOUT_STACK);
			return 1;
		}
		// Loaded only here: this process enters Alchemy's runtime phase, where Durable Objects bind.
		await import("./program/runtime-phase.ts");
		const { gatewayRuntime, rivetProgram } = await import("./program/rivet-program.ts");
		const program = rivetProgram({ configPath, env: process.env, log: (message, error) => console.error(message, ...(error === undefined ? [] : [error])) });
		server = await serveProgram({ program: program.pipe(Layer.provide(gatewayRuntime(process.env))) as never, host: address.host, port: address.port });
	} catch (error) {
		if (error instanceof InstanceConfigError) {
			console.error(error.message);
			return 1;
		}
		throw error;
	}
	console.log(`Open Ship listening on ${server.url}`);
	await new Promise<void>((resolve) => {
		const stop = () => resolve();
		process.once("SIGTERM", stop);
		process.once("SIGINT", stop);
	});
	await server.close();
	return 0;
}

/** What `setup` prints when `OPEN_SHIP_CONFIG_YAML` holds the Instance config, which setup cannot write. */
const SETUP_WITH_CONFIG_YAML = `setup does not run while ${CONFIG_YAML_ENV} is set: setup cannot write the Instance config in a variable.
Run setup on a computer without ${CONFIG_YAML_ENV}. Then add these lines to ${CONFIG_YAML_ENV}, with the app ID that setup prints,
and put the content of the private-key.pem and webhook-secret files that setup writes in the two variables:

github:
  app_id: <app ID>
  private_key_env: GITHUB_APP_PRIVATE_KEY
  webhook_secret_env: GITHUB_WEBHOOK_SECRET
`;

async function setup(args: string[]): Promise<number> {
	if (configFromEnv(process.env)) {
		console.error(SETUP_WITH_CONFIG_YAML);
		return 1;
	}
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
		case "personal-sign-ins":
			return personalSignIns(rest);
		case "import-0.3":
			return importFrom03(rest);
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

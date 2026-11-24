#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// The open-ship command line. Commands: serve, setup.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createGitHubForge } from "./forge/github.ts";
import { startSetup } from "./forge/setup.ts";
import { InstanceConfigError } from "./instance-config/instance-config.ts";
import { bootInstance } from "./instance.ts";

const USAGE = `Usage: open-ship <command> [options]

Commands:
  serve [--config <path>]   Start the Instance. The config path defaults to $OPEN_SHIP_CONFIG or ./open-ship.yml.
  setup --url <public URL> [--org <org>] [--name <app name>] [--config <path>]
        [--github-url <url>] [--api-url <url>] [--host <host>] [--port <port>]
                            Create the GitHub App from a manifest and write its ID and keys for the Instance config.
                            Open the printed local page in a browser. --github-url is for GitHub Enterprise Server.
`;

async function serve(args: string[]): Promise<number> {
	const { values } = parseArgs({ args, options: { config: { type: "string", short: "c" } } });
	const configPath = values.config ?? process.env.OPEN_SHIP_CONFIG ?? "open-ship.yml";
	let instance: Awaited<ReturnType<typeof bootInstance>>;
	try {
		instance = await bootInstance({ configPath, env: process.env, forge: (config) => createGitHubForge(config.github, { gitDir: join(config.dataDir, "forge-git") }),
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

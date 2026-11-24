#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// The open-ship command line. Commands: serve.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createGitHubForge } from "./forge/github.ts";
import { InstanceConfigError } from "./instance-config/instance-config.ts";
import { bootInstance } from "./instance.ts";

const USAGE = `Usage: open-ship <command> [options]

Commands:
  serve [--config <path>]   Start the Instance. The config path defaults to $OPEN_SHIP_CONFIG or ./open-ship.yml.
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

async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	switch (command) {
		case "serve":
			return serve(rest);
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

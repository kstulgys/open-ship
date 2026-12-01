// A fake docker CLI for tests, run by node. Each container is a folder on the test host, and `docker exec` runs a
// real process in that folder. The container paths that the docker driver uses (/workspace, /tmp, /root, the daemon
// and the ready marker) map into the folder of the container, in arguments, in variables and in `sh -c` scripts, and
// back again in what a command prints. It is no sandbox: the processes run as the test user.
//
// Usage: node fake-docker-cli.ts <state folder> <docker arguments...>. The state folder holds `docker.log`, one folder
// per container in `containers`, and the `report-network` file: when it exists, `docker inspect` reports its text
// as the network mode of every container. When the `daemon-down` file exists, every command fails as the Docker CLI
// does when it cannot reach the Docker daemon.
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface Container {
	network: string;
	running: boolean;
	env: Record<string, string>;
	labels: Record<string, string>;
}

const [state = "", command = "", ...args] = process.argv.slice(2);
appendFileSync(join(state, "docker.log"), `${[command, ...args].join(" ")}\n`);
const folder = (name: string) => join(state, "containers", name);
const configFile = (name: string) => join(folder(name), "config.json");
const PATHS = /(^|[\s'"=:])(\/workspace|\/tmp|\/root|\/usr\/local\/bin\/pi-env|\/\.open-ship-ready)(?=$|[/\s'";])/g;

function fail(message: string, code = 1): never {
	process.stderr.write(`${message}\n`);
	process.exit(code);
}

function container(name: string): Container {
	if (!existsSync(configFile(name))) fail(`Error response from daemon: No such container: ${name}`);
	return JSON.parse(readFileSync(configFile(name), "utf8")) as Container;
}

function save(name: string, config: Container): void {
	writeFileSync(configFile(name), JSON.stringify(config));
}

/** A container path as a path on the test host. */
function inside(root: string, text: string): string {
	return text.replace(PATHS, (_match, before: string, path: string) => `${before}${root}${path}`);
}

/** Split the options of a docker command from the rest. `withValue`: the options that take a value. */
function options(argv: readonly string[], withValue: readonly string[]): { flags: [string, string][]; rest: string[] } {
	const flags: [string, string][] = [];
	let i = 0;
	while (i < argv.length && argv[i]!.startsWith("-")) {
		const flag = argv[i]!;
		if (withValue.includes(flag)) {
			flags.push([flag, argv[i + 1] ?? ""]);
			i += 2;
		} else {
			flags.push([flag, ""]);
			i += 1;
		}
	}
	return { flags, rest: argv.slice(i) };
}

/** `-e NAME=value` sets a value; `-e NAME` takes the value from the environment of the docker command. */
function variables(flags: [string, string][]): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [flag, value] of flags) {
		if (flag !== "-e") continue;
		const at = value.indexOf("=");
		if (at >= 0) env[value.slice(0, at)] = value.slice(at + 1);
		else if (process.env[value] !== undefined) env[value] = process.env[value]!;
	}
	return env;
}

if (existsSync(join(state, "daemon-down"))) fail("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");

switch (command) {
	case "run": {
		const { flags, rest } = options(args, ["--name", "--label", "--network", "--pids-limit", "--memory", "--cpus", "-w", "-e", "--entrypoint"]);
		const name = flags.find(([flag]) => flag === "--name")?.[1] ?? fail("fake docker: run needs --name", 2);
		if (existsSync(folder(name))) fail(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.`, 125);
		if (rest.length === 0) fail("docker: run needs an image", 125);
		for (const path of ["tmp", "root", "usr/local/bin"]) mkdirSync(join(folder(name), "root", path), { recursive: true });
		const labels = Object.fromEntries(flags.filter(([flag]) => flag === "--label").map(([, label]) => label.split("=", 2) as [string, string]));
		const network = flags.find(([flag]) => flag === "--network")?.[1] ?? "bridge";
		save(name, { network, running: true, env: variables(flags), labels });
		process.stdout.write(`${name}-id\n`);
		break;
	}
	case "inspect": {
		const { flags, rest } = options(args, ["-f"]);
		const format = flags.find(([flag]) => flag === "-f")?.[1];
		const name = rest[0] ?? "";
		if (!existsSync(configFile(name))) fail(`Error: No such object: ${name}`);
		const config = container(name);
		const report = join(state, "report-network");
		if (format === "{{.State.Running}}") process.stdout.write(`${config.running}\n`);
		else if (format === "{{.HostConfig.NetworkMode}}") process.stdout.write(`${existsSync(report) ? readFileSync(report, "utf8") : config.network}\n`);
		else fail(`fake docker: no fake for inspect -f ${format}`, 2);
		break;
	}
	case "start": {
		const name = args[0] ?? "";
		save(name, { ...container(name), running: true });
		process.stdout.write(`${name}\n`);
		break;
	}
	case "exec": {
		const { flags, rest } = options(args, ["-w", "-e"]);
		const [name = "", program, ...argv] = rest;
		const config = container(name);
		if (!config.running) fail(`Error response from daemon: container ${name} is not running`);
		if (program === undefined) fail("docker: exec needs a command", 125);
		const root = join(folder(name), "root");
		const workdir = flags.find(([flag]) => flag === "-w")?.[1];
		const cwd = workdir === undefined ? root : inside(root, workdir);
		if (!existsSync(cwd)) fail(`OCI runtime exec failed: chdir to cwd ("${cwd.replace(root, "")}") set in config.json failed: no such file or directory`, 126);
		const env = Object.fromEntries(Object.entries({ ...config.env, ...variables(flags) }).map(([k, v]) => [k, inside(root, v)]));
		const r = spawnSync(program, argv.map((arg) => inside(root, arg)), {
			cwd,
			env,
			input: flags.some(([flag]) => flag === "-i") ? readFileSync(0) : undefined,
			maxBuffer: 1024 * 1024 * 1024,
		});
		if (r.error) fail(`OCI runtime exec failed: exec: "${program}": executable file not found in $PATH`, 127);
		// The program sees the paths of the test host; what it prints shows the container paths again.
		const back = (bytes: Buffer) => (bytes.includes(root) ? Buffer.from(bytes.toString("latin1").replaceAll(root, ""), "latin1") : bytes);
		process.stdout.write(back(r.stdout));
		process.stderr.write(back(r.stderr));
		process.exitCode = r.status ?? 1;
		break;
	}
	case "cp": {
		const [source = "", destination = ""] = args;
		const at = destination.indexOf(":");
		const name = destination.slice(0, at);
		container(name);
		const target = inside(join(folder(name), "root"), destination.slice(at + 1));
		if (!existsSync(dirname(target))) fail(`Error response from daemon: Could not find the file ${dirname(destination.slice(at + 1))} in container ${name}`);
		copyFileSync(source, target);
		chmodSync(target, statSync(source).mode);
		break;
	}
	case "rm": {
		const name = args.at(-1) ?? "";
		if (!existsSync(folder(name))) fail(`Error response from daemon: No such container: ${name}`);
		rmSync(folder(name), { recursive: true, force: true });
		process.stdout.write(`${name}\n`);
		break;
	}
	default:
		fail(`fake docker: no fake for ${command}`, 2);
}

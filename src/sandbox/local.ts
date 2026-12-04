// The local Sandbox driver: a folder on the host. For development and tests only: commands run as the Instance user
// and can read anything that user can read. It keeps the Instance environment out of commands, and nothing more. It
// cannot turn the network off; `serve` and `check-config` warn about that.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exists } from "../shared/files.ts";
import { IMAGE_START, readDockerSize } from "./docker.ts";
import { type SandboxBackendDefinition, type SandboxDriver, type SandboxLayout, spawnCollect } from "./sandbox-parts.ts";

/**
 * The local backend owns no keys. It accepts the image and the size keys of the docker backend and ignores them, so one
 * Instance config works on both.
 */
export const localDefinition: SandboxBackendDefinition<"local"> = {
	name: "local",
	read(v, sandbox) {
		readDockerSize(v, sandbox);
		if (sandbox.allow_unsafe_local === undefined || sandbox.allow_unsafe_local === false) {
			v.fail(
				"sandbox.backend",
				"local runs model commands on this host with no isolation; set sandbox.allow_unsafe_local: true to use it (development and tests only)",
			);
		}
		return { backend: "local" };
	},
	ownedKeys: [],
	acceptedKeys: ["image", "memory", "cpus"],
	refusal: () => undefined,
	secretNames: () => [],
	startsFrom: IMAGE_START,
	sizedBy: undefined,
	readsSize: undefined,
	where: () => undefined,
	warnings(settings, dataDir) {
		const warnings = [
			`WARNING: sandbox.backend is local. Steward sessions run model commands on this host as the Instance user, with no isolation. ` +
				`That code can read the data folder (${dataDir}) and the Instance environment, including the GitHub App private key. ` +
				"Use the docker backend outside development and tests.",
			// Each node keeps the Sandbox folders in its own data folder, and a Run can move to another node.
			"WARNING: The local backend does not run on an Instance stack. Each node keeps its Sandboxes in its own data folder, " +
				"so a Run that moves to another node loses its Sandbox, and the node images of Fly, Hetzner and Rivet Cloud have no git. " +
				"On an Instance stack, use docker (on the Docker host), sprites, e2b or remote.",
		];
		const offline = [...settings.environments.values()].filter((e) => e.network === "off").map((e) => e.name);
		if (offline.length > 0) {
			warnings.push(
				`WARNING: The local backend cannot turn the network off (Sandbox environment ${offline.join(", ")}). Its commands keep the network of the host.`,
			);
		}
		return warnings;
	},
	driver: (_settings, dataDir) => localDriver(join(dataDir, "sandboxes")),
};

/** `root`: the folder that holds one folder per Sandbox, `<data folder>/sandboxes`. */
export function localDriver(root: string): SandboxDriver {
	const base = (id: string) => join(root, id);
	const layout = (id: string): SandboxLayout => ({
		home: join(base(id), "home"),
		workspace: join(base(id), "workspace"),
		// The coding tools work on the host, so no daemon goes in.
		daemon: join(base(id), "pi-env"),
		tmp: join(base(id), "tmp"),
		// An empty file in a Sandbox made before the Sandbox lifecycle; it still counts.
		ready: join(base(id), ".ready"),
	});
	// PATH comes from the Instance; no other variable of the Instance environment reaches a command.
	const fixed = (id: string): Record<string, string> => ({
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: layout(id).home,
		TMPDIR: layout(id).tmp,
		LANG: "C.UTF-8",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
	});

	return {
		kind: "local",
		enforcesNetwork: false,
		async start(id) {
			await mkdir(layout(id).home, { recursive: true });
		},
		find: (id) => exists(base(id)),
		// Commands keep the network of the host.
		network: async () => "on",
		async exec(id, argv, options) {
			const [command, ...args] = argv as [string, ...string[]];
			const r = await spawnCollect(command, args, { cwd: options.cwd, env: { ...options.env, ...fixed(id) }, input: options.input });
			return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
		},
		async readFile(_id, path) {
			try {
				return await readFile(path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
				throw error;
			}
		},
		writeFile: (_id, path, bytes) => writeFile(path, bytes),
		destroy: (id) => rm(base(id), { recursive: true, force: true }),
		layout: async (id) => layout(id),
		target: (id, where, environment) => ({
			kind: "host",
			id: `sandbox:local:${id}`,
			cwd: where.workspace,
			env: { ...environment.env, ...fixed(id) },
		}),
	};
}

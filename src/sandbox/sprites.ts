// The sprites Sandbox backend: one Fly Sprite for each Steward round (ADR 0007). A Sprite is a Firecracker microVM that
// Fly runs, with node and git already installed. It starts from no image: the setup script of the Sandbox environment
// prepares it. The code goes in and the commits come out as git bundles, as on the other backends, so the Instance
// still pushes with the app token. Only the Instance's own Sprites calls use the Sprites token: no Sprite command gets it.
//
// The Sprite name comes from the Sandbox id, so `open` finds the Sprite of a round after a restart. One Sprites file
// write takes at most 16 MiB, so bytes go into a Sprite as a stream on the stdin of `cat`. The commits bundle comes back
// with a file read. The coding tools reach a pi-env daemon in the Sprite: the backend joins the Unix socket of the pi-env
// client (see daemon-bridge.ts) to the stdin and stdout of a Sprites command that runs the daemon. That command needs no
// terminal, and while it runs, the Sprite does not pause.
//
// The variables of a Sandbox environment go to each command on its stdin, never in the exec URL, which carries only the
// fixed variables.
//
// For `network: off`, the backend sets a network policy that denies every domain before the Sprite runs a command, and
// reads it back. When the Sprite reports another policy, `create`, `open` and `check` throw, so the round stops
// before the model runs.
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { packagedDaemon } from "@earendil-works/pi-env";
import type { NetworkPolicy, Sprite, SpritesClient } from "@fly/sprites";
import type { SandboxEnvironment, SandboxSettings } from "../instance-config/instance-config.ts";
import { bridgeCommand, bridgeSockets, daemonRequest } from "./daemon-bridge.ts";
import {
	checkId,
	checkout,
	daemonArch,
	environmentOf,
	INPUT_CHUNK,
	mustEnvironment,
	type RunResult,
	type Sandbox,
	type SandboxBackend,
	sandboxOf,
	shellQuote,
} from "./sandbox-parts.ts";

/** Every Sprite that Open Ship makes has a name that starts with this, so an Operator can tell them apart. */
const NAME_PREFIX = "open-ship-";
/** The longest Sprite name that Open Ship makes, as for a DNS label. A Sandbox id can have 63 characters too. */
const MAX_NAME = 63;
/** The characters of the hash at the end of a shortened Sprite name. */
const NAME_HASH = 8;

/**
 * The Sprite of Sandbox `id`: the prefix and the id. When that is longer than `MAX_NAME`, the id is cut and a hash of
 * the whole id goes at the end, so the name stays the same for the same id and two ids get two names.
 */
function spriteName(id: string): string {
	const name = `${NAME_PREFIX}${id}`;
	if (name.length <= MAX_NAME) return name;
	const hash = createHash("sha256").update(id).digest("hex").slice(0, NAME_HASH);
	return `${name.slice(0, MAX_NAME - NAME_HASH - 1)}-${hash}`;
}

/**
 * The network policy of a Sandbox environment with `network: off`: it denies every domain. An empty policy means no
 * limit on Sprites, so the backend never sends one for `network: off`.
 */
const DENY_ALL: NetworkPolicy = { rules: [{ domain: "*", action: "deny" }] };
/**
 * Whether `policy` blocks every domain: it denies `*` and allows nothing. The Sprites API can give the policy back in
 * another form than it got it, so this compares the rules, not the JSON.
 */
function deniesAll(policy: NetworkPolicy | undefined): boolean {
	const rules = Array.isArray(policy?.rules) ? policy.rules : [];
	return (
		rules.length > 0 &&
		rules.every((rule) => rule.action === "deny") &&
		rules.some((rule) => rule.domain === "*" && rule.include === undefined)
	);
}

/**
 * How long the pi-env daemon runs on after its WebSocket closes. When the Instance stops with no goodbye, the daemon
 * stops after this time and does not keep the Sprite awake. A new pi-env client starts a new daemon.
 */
const DAEMON_RUN_AFTER_DISCONNECT = "30s";
/**
 * A command that reads the variables of the Sandbox environment from stdin, then runs its arguments. The variables do
 * not go in the exec URL, where proxies and logs could see them. `cat` reads stdin, because `/dev/stdin` cannot be
 * opened when stdin is a socket.
 */
const WITH_VARIABLES = 'set -a; eval "$(cat)"; set +a; exec "$@"';

/** Where things are in one Sprite. The Sprite's own user runs every command, so they are all in its home folder. */
interface SpriteLayout {
	readonly name: string;
	readonly home: string;
	/** The fixed variables of each command: the Sprite's own PATH and home. The variables of the Sandbox environment come first, so these win. */
	readonly env: Readonly<Record<string, string>>;
	readonly workspace: string;
	readonly daemon: string;
	readonly tmp: string;
	/** A file that `create` writes last, with the name of the Sandbox environment, so a half-made Sprite is never taken for a ready one. */
	readonly ready: string;
}

/** The folder in the Sprite's home folder where Open Ship keeps its own files. */
const OWN_FOLDER = ".open-ship";

function layoutOf(name: string, home: string, path: string): SpriteLayout {
	const own = `${home}/${OWN_FOLDER}`;
	return {
		name,
		home,
		env: { PATH: path, HOME: home, LANG: "C.UTF-8", GIT_TERMINAL_PROMPT: "0" },
		workspace: `${home}/workspace`,
		daemon: `${own}/pi-env`,
		tmp: `${own}/tmp`,
		ready: `${own}/ready`,
	};
}

interface Output {
	readonly exitCode: number;
	readonly stdout: Buffer;
	readonly stderr: Buffer;
}

/**
 * Run a program in a Sprite and wait for it. `input` goes to its stdin as a stream, after the exec WebSocket opens, and
 * then stdin ends. Throws when the connection ends before the program does.
 */
async function command(
	sprite: Sprite,
	argv: readonly string[],
	options: { cwd?: string; env?: Readonly<Record<string, string>>; input?: Uint8Array },
): Promise<Output> {
	const [file, ...args] = argv as [string, ...string[]];
	const cmd = sprite.spawn(file, args, {
		...(options.cwd !== undefined && { cwd: options.cwd }),
		...(options.env !== undefined && { env: { ...options.env } }),
	});
	const failed = new Promise<never>((_, reject) => cmd.on("error", reject));
	failed.catch(() => undefined);
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	cmd.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
	cmd.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
	// Bytes written before the WebSocket opens are lost.
	await Promise.race([new Promise((resolve) => cmd.once("spawn", resolve)), failed]);
	const input = options.input ?? new Uint8Array();
	for (let at = 0; at < input.length; at += INPUT_CHUNK) cmd.stdin.write(Buffer.from(input.subarray(at, at + INPUT_CHUNK)));
	cmd.stdin.end();
	const exitCode = await Promise.race([cmd.wait(), failed]);
	if (exitCode === -1) throw new Error(`The Sprites connection closed before ${file} ended`);
	// The SDK ends only the readable side of these streams.
	await Promise.all([finished(cmd.stdout, { writable: false }), finished(cmd.stderr, { writable: false })]);
	return { exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

/** `env` as shell assignments that `WITH_VARIABLES` runs, without the names that `fixed` sets. */
function variables(env: Readonly<Record<string, string>>, fixed: Readonly<Record<string, string>>): Uint8Array {
	const lines = Object.entries(env)
		.filter(([name]) => !(name in fixed))
		.map(([name, value]) => `${name}=${shellQuote(value)}\n`);
	return Buffer.from(lines.join(""));
}

/** The status of a Sprites API error, or `undefined` for another error. */
function statusOf(error: unknown): number | undefined {
	const status = (error as { statusCode?: unknown }).statusCode;
	return typeof status === "number" ? status : undefined;
}

/** A Sprites API error with its HTTP status, as `check-config` prints it. */
function withStatus(error: unknown): Error {
	const status = statusOf(error);
	if (status === undefined) return error as Error;
	return new Error(`Sprites API error ${status}: ${(error as Error).message}`, { cause: error });
}

export function spritesBackend(settings: SandboxSettings, dataDir: string): SandboxBackend {
	const account = settings.sprites;
	if (!account) throw new Error("The sprites backend needs sandbox.sprites settings");
	let client: Promise<SpritesClient> | undefined;
	const sdk = () =>
		(client ??= import("@fly/sprites").then(
			({ SpritesClient }) => new SpritesClient(account.token, { ...(account.apiUrl !== undefined && { baseURL: account.apiUrl }) }),
		));
	const bridges = bridgeSockets(join(dataDir, "sprites"));

	/**
	 * Where things are in a Sprite, from one command that gets the Sprite's own home folder and PATH, and the Sandbox
	 * environment that its ready file names. `readyFor` is `undefined` when the Sprite has no ready file: it is half-made.
	 */
	async function discover(sprite: Sprite): Promise<{ layout: SpriteLayout; readyFor: string | undefined }> {
		const script = `printf '%s\\n%s\\n' "$HOME" "$PATH"; f="$HOME/${OWN_FOLDER}/ready"; if [ -f "$f" ]; then echo ready; cat "$f"; fi`;
		const r = await command(sprite, ["sh", "-c", script], {});
		if (r.exitCode !== 0) throw new Error(`The Sprite ${sprite.name} did not answer: ${r.stderr.toString("utf8").trim()}`);
		const [home = "", path = "", ready, ...environment] = r.stdout.toString("utf8").split("\n");
		if (!home.startsWith("/")) throw new Error(`The Sprite ${sprite.name} has no home folder`);
		return { layout: layoutOf(sprite.name, home, path), readyFor: ready === "ready" ? environment.join("\n").trim() : undefined };
	}

	/** Create the Sprite `name`. A Sprites API error gets its HTTP status. */
	async function createSprite(name: string): Promise<Sprite> {
		const sprites = await sdk();
		return sprites.createSprite(name).catch((error: unknown) => {
			throw withStatus(error);
		});
	}

	/** Run a program (no shell) in the Sprite, with the variables of `environment`. */
	async function run(sprite: Sprite, layout: SpriteLayout, argv: readonly string[], environment: SandboxEnvironment, cwd = layout.workspace): Promise<RunResult> {
		const r = await command(sprite, ["sh", "-c", WITH_VARIABLES, "sh", ...argv], {
			cwd,
			env: layout.env,
			input: variables(environment.env, layout.env),
		});
		return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") };
	}

	async function runOrThrow(sprite: Sprite, layout: SpriteLayout, argv: readonly string[], environment: SandboxEnvironment, cwd?: string): Promise<string> {
		const r = await run(sprite, layout, argv, environment, cwd);
		if (r.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in the Sprite: ${(r.stderr || r.stdout).trim()}`);
		return r.stdout.trim();
	}

	/** Write `bytes` to `path` in the Sprite as a stream on stdin, so the 16 MiB limit of a Sprites file write does not apply. */
	async function writeBytes(sprite: Sprite, layout: SpriteLayout, path: string, bytes: Uint8Array): Promise<void> {
		const r = await command(sprite, ["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", path], {
			cwd: layout.home,
			env: layout.env,
			input: bytes,
		});
		if (r.exitCode !== 0) throw new Error(`Cannot write ${path} in the Sprite: ${r.stderr.toString("utf8").trim()}`);
	}

	/**
	 * Read the network policy of the Sprite back. When it is not the deny policy, throw: the round stops before the model
	 * runs, so `network: off` never runs with the network on.
	 */
	async function confirmDeny(sprite: Sprite): Promise<void> {
		const policy = await sprite.getNetworkPolicy();
		if (!deniesAll(policy)) {
			throw new Error(`network: off, but the Sprite did not report the deny policy. It reports ${JSON.stringify(policy)}`);
		}
	}

	/** For `network: off`, set the deny policy and read it back. It comes first, so no command runs in the Sprite with the network on. */
	async function denyIfOff(sprite: Sprite, environment: SandboxEnvironment): Promise<void> {
		if (environment.network !== "off") return;
		await sprite.updateNetworkPolicy(DENY_ALL);
		await confirmDeny(sprite);
	}

	/** Remove the Sprite `name`. A Sprite that is already gone is no error. */
	async function remove(name: string): Promise<void> {
		const sprites = await sdk();
		await sprites.deleteSprite(name).catch((error: unknown) => {
			if (statusOf(error) !== 404) throw error;
		});
	}

	/**
	 * One pi-env client on `socket`: start the daemon in the Sprite as a command with no terminal, then pass bytes both
	 * ways. The command's stdin takes bytes only after its WebSocket opens.
	 */
	async function serveDaemon(socket: Socket, sprite: Sprite, layout: SpriteLayout): Promise<void> {
		socket.on("error", () => socket.destroy());
		const first = await daemonRequest(socket);
		const cmd = sprite.spawn(layout.daemon, first.line.split(" "), {
			cwd: layout.workspace,
			env: { ...layout.env },
			maxRunAfterDisconnect: DAEMON_RUN_AFTER_DISCONNECT,
		});
		cmd.on("error", () => socket.destroy());
		cmd.on("exit", () => socket.end());
		cmd.stdout.on("data", (chunk: Buffer) => socket.write(chunk));
		cmd.stderr.resume();
		socket.on("close", () => {
			cmd.kill("SIGKILL");
			cmd.close();
		});
		cmd.once("spawn", () => {
			if (first.rest.length > 0) cmd.stdin.write(first.rest);
			socket.on("data", (chunk: Buffer) => cmd.stdin.write(chunk));
			socket.on("end", () => cmd.stdin.end());
			socket.resume();
		});
	}

	async function sandboxFor(id: string, sprite: Sprite, layout: SpriteLayout, environment: SandboxEnvironment): Promise<Sandbox> {
		const bridge = await bridges.ensure(id, (socket) => serveDaemon(socket, sprite, layout));
		return sandboxOf({
			id,
			target: {
				kind: "daemon",
				id: `sandbox:sprites:${id}`,
				cwd: layout.workspace,
				env: { ...environment.env, ...layout.env },
				command: bridgeCommand(bridge),
			},
			environment,
			run: (argv) => run(sprite, layout, argv, environment),
			readBytes: async (path) => new Uint8Array(await sprite.filesystem().readFile(path, null)),
			writeBytes: (path, bytes) => writeBytes(sprite, layout, path, bytes),
			tmp: layout.tmp,
			async dispose() {
				bridges.close(id);
				await remove(layout.name);
			},
		});
	}

	async function open(id: string): Promise<Sandbox | undefined> {
		checkId(id);
		const sprites = await sdk();
		const sprite = await sprites.getSprite(spriteName(id)).catch((error: unknown) => {
			if (statusOf(error) === 404) return undefined;
			throw error;
		});
		if (!sprite) return undefined;
		const { layout, readyFor } = await discover(sprite);
		if (readyFor === undefined) return undefined;
		const environment = environmentOf(settings, readyFor);
		if (!environment) return undefined;
		if (environment.network === "off") {
			// After a restart, the Sprite must still deny the network. When it does not, it is removed.
			await confirmDeny(sprite).catch(async (error: unknown) => {
				bridges.close(id);
				await remove(sprite.name).catch(() => undefined);
				throw error;
			});
		}
		return sandboxFor(id, sprite, layout, environment);
	}

	return {
		kind: "sprites",
		open,
		async check(environment) {
			const name = spriteName(`check-${randomBytes(6).toString("hex")}`);
			const sprite = await createSprite(name);
			try {
				await denyIfOff(sprite, environment);
				const { layout } = await discover(sprite);
				return await runOrThrow(sprite, layout, ["git", "--version"], environment, layout.home);
			} finally {
				await remove(name).catch(() => undefined);
			}
		},
		async create(spec) {
			const opened = await open(spec.id);
			if (opened) return opened;
			const environment = mustEnvironment(settings, spec.environment);
			const name = spriteName(spec.id);
			// A Sprite that a crash left half-made is removed first.
			bridges.close(spec.id);
			await remove(name);
			const sprite = await createSprite(name);
			try {
				await denyIfOff(sprite, environment);
				const { layout } = await discover(sprite);
				await runOrThrow(sprite, layout, ["mkdir", "-p", layout.workspace, layout.tmp], environment, layout.home);
				const arch = daemonArch(await runOrThrow(sprite, layout, ["uname", "-m"], environment, layout.home));
				await writeBytes(sprite, layout, layout.daemon, await readFile(packagedDaemon({ platform: "linux", arch })));
				await runOrThrow(sprite, layout, ["chmod", "755", layout.daemon], environment, layout.home);
				const bundle = `${layout.tmp}/open-ship-import.bundle`;
				await writeBytes(sprite, layout, bundle, spec.bundle);
				await checkout((argv) => run(sprite, layout, argv, environment), bundle, spec);
				await runOrThrow(sprite, layout, ["rm", "-f", bundle], environment, layout.home);
				await writeBytes(sprite, layout, layout.ready, Buffer.from(`${environment.name}\n`));
				return await sandboxFor(spec.id, sprite, layout, environment);
			} catch (error) {
				await remove(name).catch(() => undefined);
				throw error;
			}
		},
	};
}

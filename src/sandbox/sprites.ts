// The sprites Sandbox driver: one Fly Sprite for each Steward round (ADR 0007). A Sprite is a Firecracker microVM that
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
// For `network: off`, the driver sets a network policy that denies every domain before the Sprite runs a command. The
// Sandbox lifecycle (lifecycle.ts) reads the policy back, and stops the round before the model runs when the Sprite
// reports another policy.
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import type { NetworkPolicy, Sprite, SpritesClient } from "@fly/sprites";
import { isRaw, type Raw, type Validator } from "../instance-config/validator.ts";
import { bridgeCommand, bridgeSockets, daemonRequest } from "./daemon-bridge.ts";
import {
	INPUT_CHUNK,
	probeHome,
	type RunResult,
	type SandboxBackendDefinition,
	type SandboxDriver,
	type SandboxLayout,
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
/**
 * The same for a command that gets input on stdin: the first line gives the length of the variables, then the variables
 * come, then the input. `read` and `dd bs=1` take no byte more than they need, so the input stays for the command.
 */
const WITH_VARIABLES_THEN_INPUT = 'IFS= read -r n; set -a; eval "$(dd bs=1 count="$n" 2>/dev/null)"; set +a; exec "$@"';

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

/**
 * The Fly account of the `sprites` backend (ADR 0007). Only the Instance's own Sprites calls use the token: it never
 * enters a Sprite.
 */
export interface SpritesSettings {
	/** The environment variable that holds the Sprites token. */
	readonly tokenEnv: string;
	readonly token: string;
	/** The Sprites API, such as a proxy or a test server; `undefined` for Fly's own service. */
	readonly apiUrl: string | undefined;
}

/** The variable that holds the Sprites token when `sandbox.sprites.token_env` names none. */
const DEFAULT_SPRITES_TOKEN_ENV = "SPRITES_TOKEN";

/** `sandbox.sprites`: the Sprites token and an optional API URL. The token must be set on the `sprites` backend. */
function readSprites(v: Validator, sandbox: Raw): SpritesSettings | undefined {
	const sprites = v.object("sandbox.sprites", sandbox.sprites ?? {}, ["token_env", "api_url"]) ?? {};
	const token = v.secret("sandbox.sprites.token_env", sprites.token_env ?? DEFAULT_SPRITES_TOKEN_ENV);
	const apiUrl = v.optionalString("sandbox.sprites.api_url", sprites.api_url)?.replace(/\/+$/, "");
	if (apiUrl !== undefined && !/^https?:\/\//.test(apiUrl)) v.fail("sandbox.sprites.api_url", "must be an http or https URL");
	return token && { tokenEnv: token.env, token: token.value, apiUrl };
}

/**
 * The variable of the Sprites token, from the raw config. It can start more Sprites on the Fly account, so it stays out
 * of each Sandbox on each backend (ADR 0007). The config can name it on any backend, so it is read with no check.
 */
function spritesSecretNames(sandbox: Raw): [name: string, what: string][] {
	const name = (isRaw(sandbox.sprites) ? sandbox.sprites.token_env : undefined) ?? DEFAULT_SPRITES_TOKEN_ENV;
	return typeof name === "string" && name !== "" ? [[name, "the Sprites token"]] : [];
}

export const spritesDefinition: SandboxBackendDefinition<"sprites"> = {
	name: "sprites",
	read(v, sandbox) {
		const sprites = readSprites(v, sandbox);
		return sprites && { backend: "sprites", sprites };
	},
	ownedKeys: ["sprites"],
	acceptedKeys: [],
	refusal: () => undefined,
	secretNames: spritesSecretNames,
	startsFrom: {
		key: undefined,
		default: undefined,
		refusal: "on the sprites backend a Sandbox environment has no image, and its setup script prepares the Sprite",
		shows: () => "base Sprite",
	},
	sizedBy: "Fly sets the size of the Sprite",
	readsSize: undefined,
	where: () => undefined,
	warnings: () => [],
	driver: (settings, dataDir) => spritesDriver(settings.sprites, dataDir),
};

/** What the driver keeps for a Sprite once it has found its layout: the layout, the fixed variables and the bridge socket. */
interface Found {
	readonly layout: SandboxLayout;
	readonly fixed: Readonly<Record<string, string>>;
	readonly socket: string;
}
export function spritesDriver(account: SpritesSettings, dataDir: string): SandboxDriver {
	let client: Promise<SpritesClient> | undefined;
	const sdk = () =>
		(client ??= import("@fly/sprites").then(
			({ SpritesClient }) => new SpritesClient(account.token, { ...(account.apiUrl !== undefined && { baseURL: account.apiUrl }) }),
		));
	const bridges = bridgeSockets(join(dataDir, "sprites"));
	/** The layout and fixed variables of each Sprite that `layout` found, and the bridge socket of its coding tools. */
	const found = new Map<string, Found>();

	/** A handle to the Sprite of Sandbox `id`. It makes no API call. */
	const sprite = async (id: string): Promise<Sprite> => (await sdk()).sprite(spriteName(id));

	/**
	 * Where things are in the Sprite, from one command that prints its own home folder and PATH. The command runs with
	 * the Sprite's own variables. The bridge socket of the coding tools starts here too, because `target` cannot wait.
	 */
	async function probe(id: string): Promise<Found> {
		const handle = await sprite(id);
		const { layout, fixed } = await probeHome(`The Sprite ${handle.name}`, async (argv) => {
			const r = await command(handle, argv, {});
			return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") };
		});
		const socket = await bridges.ensure(id, (connection) => serveDaemon(connection, handle, layout, fixed));
		const entry = { layout, fixed, socket };
		found.set(id, entry);
		return entry;
	}

	const known = async (id: string): Promise<Found> => found.get(id) ?? (await probe(id));

	/**
	 * One pi-env client on `socket`: start the daemon in the Sprite as a command with no terminal, then pass bytes both
	 * ways. The command's stdin takes bytes only after its WebSocket opens.
	 */
	async function serveDaemon(socket: Socket, handle: Sprite, layout: SandboxLayout, fixed: Readonly<Record<string, string>>): Promise<void> {
		socket.on("error", () => socket.destroy());
		const first = await daemonRequest(socket);
		const cmd = handle.spawn(layout.daemon, first.line.split(" "), {
			cwd: layout.workspace,
			env: { ...fixed },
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

	return {
		kind: "sprites",
		enforcesNetwork: true,
		async start(id, environment) {
			const sprites = await sdk();
			const created = await sprites.createSprite(spriteName(id)).catch((error: unknown) => {
				throw withStatus(error);
			});
			// The deny policy comes first, so no command runs in the Sprite with the network on.
			if (environment.network === "off") await created.updateNetworkPolicy(DENY_ALL);
		},
		async find(id) {
			const sprites = await sdk();
			return sprites.getSprite(spriteName(id)).then(
				() => true,
				(error: unknown) => {
					if (statusOf(error) === 404) return false;
					throw error;
				},
			);
		},
		async network(id) {
			return deniesAll(await (await sprite(id)).getNetworkPolicy()) ? "off" : "on";
		},
		async exec(id, argv, options): Promise<RunResult> {
			const { fixed } = await known(id);
			const assignments = variables(options.env, fixed);
			const [script, input] =
				options.input === undefined
					? [WITH_VARIABLES, assignments]
					: [WITH_VARIABLES_THEN_INPUT, Buffer.concat([Buffer.from(`${assignments.length}\n`), assignments, options.input])];
			const r = await command(await sprite(id), ["sh", "-c", script, "sh", ...argv], { cwd: options.cwd, env: fixed, input });
			return { exitCode: r.exitCode, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") };
		},
		async readFile(id, path) {
			try {
				return new Uint8Array(await (await sprite(id)).filesystem().readFile(path, null));
			} catch (error) {
				if ((error as { code?: unknown }).code === "ENOENT") return undefined;
				throw error;
			}
		},
		/** A stream on the stdin of `cat`, so the 16 MiB limit of a Sprites file write does not apply. */
		async writeFile(id, path, bytes) {
			const { layout, fixed } = await known(id);
			const r = await command(await sprite(id), ["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", path], {
				cwd: layout.home,
				env: fixed,
				input: bytes,
			});
			if (r.exitCode !== 0) throw new Error(`Cannot write ${path} in the Sprite: ${r.stderr.toString("utf8").trim()}`);
		},
		async destroy(id) {
			bridges.close(id);
			found.delete(id);
			const sprites = await sdk();
			await sprites.deleteSprite(spriteName(id)).catch((error: unknown) => {
				if (statusOf(error) !== 404) throw error;
			});
		},
		layout: async (id) => (await probe(id)).layout,
		target(id, layout, environment) {
			const entry = found.get(id);
			if (!entry) throw new Error(`The sprites driver has no layout of Sandbox ${id}`);
			return {
				kind: "daemon",
				id: `sandbox:sprites:${id}`,
				cwd: layout.workspace,
				env: { ...environment.env, ...entry.fixed },
				command: bridgeCommand(entry.socket),
			};
		},
	};
}

// The Sandbox lifecycle: create, open, destroy and check, written once over a Sandbox driver. Each Sandbox backend
// is a driver (sandbox-parts.ts) that starts a Sandbox, runs a command and moves files. The lifecycle owns the order of
// the steps: the network read-back, the ready marker that `create` writes last, and the destroy of a Sandbox when a
// step fails.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { packagedDaemon } from "@earendil-works/pi-env";
import type { SandboxEnvironment } from "../instance-config/instance-config.ts";
import {
	checkId,
	checkout,
	daemonArch,
	type Sandbox,
	type SandboxBackend,
	type SandboxDriver,
	type SandboxLayout,
	type SandboxSpec,
	sandboxOf,
} from "./sandbox-parts.ts";

export function sandboxLifecycle(driver: SandboxDriver): SandboxBackend {
	/**
	 * A Sandbox of an environment with `network: off` must report the network off, on a backend that can turn it off.
	 * When it reports another network, destroy the Sandbox and throw. When the network cannot be read, throw that error
	 * and keep the Sandbox: the read failed, not the Sandbox.
	 */
	async function confirmNetwork(id: string, environment: SandboxEnvironment): Promise<void> {
		if (environment.network !== "off" || !driver.enforcesNetwork) return;
		const reported = await driver.network(id);
		if (reported !== "off") {
			await driver.destroy(id).catch(() => undefined);
			throw new Error(
				`The Sandbox environment ${environment.name} has network: off, but the ${driver.kind} backend reports network ${reported} for Sandbox ${id}`,
			);
		}
	}

	/** Run `steps` on Sandbox `id`. When a step fails, destroy the Sandbox and throw the error of the step. */
	async function destroyOnFailure<T>(id: string, steps: () => Promise<T>): Promise<T> {
		try {
			return await steps();
		} catch (error) {
			await driver.destroy(id).catch(() => undefined);
			throw error;
		}
	}

	function sandbox(id: string, layout: SandboxLayout, environment: SandboxEnvironment): Sandbox {
		return sandboxOf({
			id,
			target: driver.target(id, layout, environment),
			environment,
			run: (argv) => driver.exec(id, argv, { cwd: layout.workspace, env: environment.env }),
			async readBytes(path) {
				const bytes = await driver.readFile(id, path);
				if (bytes === undefined) throw new Error(`Cannot read ${path} in the Sandbox: no such file`);
				return bytes;
			},
			writeBytes: (path, bytes) => driver.writeFile(id, path, bytes),
			tmp: layout.tmp,
			dispose: () => driver.destroy(id),
		});
	}

	/**
	 * Fill a started Sandbox: make the folders, put the pi-env daemon in when the coding tools reach the Sandbox through
	 * it, check out the bundle of `spec`, and write the ready marker last.
	 */
	async function fill(spec: SandboxSpec, layout: SandboxLayout): Promise<void> {
		const { id, environment } = spec;
		const run = (argv: readonly string[], cwd: string) => driver.exec(id, argv, { cwd, env: environment.env });
		const must = async (argv: readonly string[]): Promise<string> => {
			const r = await run(argv, layout.home);
			if (r.exitCode !== 0) throw new Error(`${argv.join(" ")} failed in the Sandbox: ${(r.stderr || r.stdout).trim()}`);
			return r.stdout.trim();
		};
		await must(["mkdir", "-p", layout.workspace, layout.tmp]);
		if (driver.target(id, layout, environment).kind !== "host") {
			const arch = daemonArch(await must(["uname", "-m"]));
			await driver.writeFile(id, layout.daemon, await readDaemon(arch));
			await must(["chmod", "755", layout.daemon]);
		}
		const bundle = `${layout.tmp}/open-ship-import.bundle`;
		await driver.writeFile(id, bundle, spec.bundle);
		await checkout((argv) => run(argv, layout.workspace), bundle, spec);
		await must(["rm", "-f", bundle]);
		await driver.writeFile(id, layout.ready, Buffer.from(`${environment.name}\n`));
	}

	/**
	 * The opens that run now, by Sandbox id and environment name. Two opens of one Sandbox at the same time share one
	 * result. Otherwise one open can destroy the Sandbox for its network while the other open reads that network, and
	 * the other open fails with an error about a missing Sandbox.
	 */
	const opening = new Map<string, Promise<Sandbox | undefined>>();

	async function open(id: string, environment: SandboxEnvironment): Promise<Sandbox | undefined> {
		checkId(id);
		const key = `${id}\n${environment.name}`;
		const running = opening.get(key);
		if (running) return running;
		const result = openNow(id, environment).finally(() => opening.delete(key));
		opening.set(key, result);
		return result;
	}

	async function openNow(id: string, environment: SandboxEnvironment): Promise<Sandbox | undefined> {
		if (!(await driver.find(id))) return undefined;
		const layout = await driver.layout(id);
		// With no ready marker, the Sandbox is half-made, and `create` destroys it. Its network does not matter.
		if ((await driver.readFile(id, layout.ready)) === undefined) return undefined;
		await confirmNetwork(id, environment);
		return sandbox(id, layout, environment);
	}

	return {
		kind: driver.kind,
		open,
		async destroy(id) {
			checkId(id);
			await driver.destroy(id);
		},
		async check(environment) {
			const id = `check-${randomBytes(6).toString("hex")}`;
			try {
				await driver.start(id, environment, { check: true });
				await confirmNetwork(id, environment);
				const layout = await driver.layout(id);
				const r = await driver.exec(id, ["git", "--version"], { cwd: layout.home, env: environment.env });
				if (r.exitCode !== 0) throw new Error(`git --version failed: ${(r.stderr || r.stdout).trim()}`);
				return r.stdout.trim();
			} finally {
				await driver.destroy(id).catch(() => undefined);
			}
		},
		async create(spec) {
			const opened = await open(spec.id, spec.environment);
			if (opened) return opened;
			await driver.destroy(spec.id);
			const layout = await destroyOnFailure(spec.id, async () => {
				await driver.start(spec.id, spec.environment, { size: spec.size });
				await confirmNetwork(spec.id, spec.environment);
				const layout = await driver.layout(spec.id);
				await fill(spec, layout);
				return layout;
			});
			return sandbox(spec.id, layout, spec.environment);
		},
	};
}

/**
 * The folder of an installed pi-env package, for an Instance program that runs as a bundle. pi-env finds its daemon
 * builds next to its own module file, and a bundle has no pi-env folder next to it. The node image of an Instance stack
 * installs pi-env and names its folder in this variable.
 */
export const PI_ENV_PACKAGE_ENV = "OPEN_SHIP_PI_ENV_PACKAGE";

/** The file of the Linux pi-env daemon for `arch`: in OPEN_SHIP_PI_ENV_PACKAGE when it is set, else in the pi-env package. */
export function daemonFile(arch: "x64" | "arm64", env: Readonly<Record<string, string | undefined>> = process.env): string {
	const root = env[PI_ENV_PACKAGE_ENV];
	return root ? join(root, "bin", `pi-env-linux-${arch}`, "pi-env") : packagedDaemon({ platform: "linux", arch });
}

async function readDaemon(arch: "x64" | "arm64"): Promise<Buffer> {
	const file = daemonFile(arch);
	try {
		return await readFile(file);
	} catch (error) {
		throw new Error(`No pi-env daemon for linux-${arch} at ${file} (${(error as Error).message}). A bundled Instance program needs ${PI_ENV_PACKAGE_ENV}: the folder of an installed @earendil-works/pi-env package.`);
	}
}

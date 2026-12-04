import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import type { FakePullRequest } from "./harness/fake-forge.ts";
import { SandboxContainers } from "./harness/sandbox-containers.ts";
import type { ToolResultSeen } from "./harness/scripted-models.ts";
import { TestInstance, type TestInstanceOptions } from "./harness/test-instance.ts";


const BASE_SUM = "export function sum(values: number[]): number {\n\treturn values.reduce((a, b) => a + b, 0);\n}\n";
const BROKEN_SUM = "export function sum(values: number[]): number {\n\tlet total = 1;\n\tfor (const v of values) total += v;\n\treturn total;\n}\n";

async function failingPullRequest(instance: TestInstance, number: number): Promise<FakePullRequest> {
	const pr = await instance.forge.addGitPullRequest(
		{ repo: "acme/app", number },
		{ base: { "src/sum.ts": BASE_SUM }, head: { "src/sum.ts": BROKEN_SUM } },
	);
	instance.forge.addCheckFailure("acme/app", pr.headSha, { name: "test", log: "expected 1 to be 0" });
	return pr;
}

/** An Instance config whose docker backend uses these remote Docker host keys. */
function dockerHost(keys: Record<string, unknown>, extra: Record<string, unknown> = {}): TestInstanceOptions["config"] {
	return (c) => (c.sandbox = { backend: "docker", ...keys, ...extra });
}

/** A folder with the three TLS client files that the docker CLI reads. Their content does not matter to validation. */
async function fakeCertDir(folder: string): Promise<string> {
	const dir = join(folder, "docker-certs");
	await mkdir(dir, { recursive: true });
	for (const name of ["ca.pem", "cert.pem", "key.pem"]) await writeFile(join(dir, name), `not a real ${name}\n`);
	return dir;
}

describe("Remote Docker host settings", () => {
	let instance: TestInstance | undefined;
	let folder: string | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
	});

	it("is refused by serve and check-config for a tcp:// docker_host without docker_cert_dir", async () => {
		const options: TestInstanceOptions = { config: dockerHost({ docker_host: "tcp://docker.example.com:2376" }) };
		const message = "sandbox.docker_cert_dir: is required with a tcp:// docker_host; the Instance reaches a remote Docker daemon only over TLS";
		await expect(TestInstance.start(options)).rejects.toThrow(message);
		instance = await TestInstance.start({ ...options, boot: false });
		await expect(instance.checkConfigOutput()).rejects.toThrow(message);
	});

	it("refuses a docker_host that is not an ssh://, tcp:// or unix:// URL, and keys that do not fit the URL", async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-docker-host-"));
		const certDir = await fakeCertDir(folder);
		const bad = await TestInstance.start({ config: dockerHost({ docker_host: "http://docker.example.com" }) }).catch((e: unknown) => e as Error);
		expect((bad as Error).message).toContain("sandbox.docker_host: must be an ssh://, tcp:// or unix:// URL");

		const mixed = await TestInstance.start({
			config: dockerHost({ docker_host: "ssh://deploy@docker.example.com", docker_cert_dir: certDir }),
		}).catch((e: unknown) => e as Error);
		expect((mixed as Error).message).toContain("sandbox.docker_cert_dir: applies only to a tcp:// docker_host");

		const local = await TestInstance.start({
			config: (c) => (c.sandbox = { backend: "local", allow_unsafe_local: true, docker_host: "ssh://deploy@docker.example.com" }),
		}).catch((e: unknown) => e as Error);
		expect((local as Error).message).toContain("sandbox.docker_host: applies only to the docker backend");
	});

	it("refuses a docker_cert_dir without the TLS client files and an SSH key file that cannot be read", async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-docker-host-"));
		const tcp = await TestInstance.start({
			config: dockerHost({ docker_host: "tcp://docker.example.com:2376", docker_cert_dir: folder }),
		}).catch((e: unknown) => e as Error);
		expect((tcp as Error).message).toContain("sandbox.docker_cert_dir: needs ca.pem, cert.pem and key.pem");

		const ssh = await TestInstance.start({
			config: dockerHost({ docker_host: "ssh://deploy@docker.example.com", docker_ssh_key_file: join(folder, "no-such-key") }),
		}).catch((e: unknown) => e as Error);
		expect((ssh as Error).message).toContain("sandbox.docker_ssh_key_file: cannot read the file");
	});

	it.each(["DOCKER_HOST", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "DOCKER_CONTEXT", "DOCKER_CONFIG"])(
		"is refused by serve and check-config when a Sandbox environment names %s",
		async (name) => {
			folder = await mkdtemp(join(tmpdir(), "open-ship-docker-host-"));
			const options: TestInstanceOptions = {
				config: dockerHost(
					{ docker_host: "tcp://docker.example.com:2376", docker_cert_dir: await fakeCertDir(folder) },
					{ environments: { ci: { env: [name] } } },
				),
				env: { [name]: "anything" },
			};
			const message = `sandbox.environments.ci.env[0]: ${name} holds the Docker daemon settings of the Instance; an Instance secret never enters a Sandbox`;
			await expect(TestInstance.start(options)).rejects.toThrow(message);
			instance = await TestInstance.start({ ...options, boot: false });
			await expect(instance.checkConfigOutput()).rejects.toThrow(message);
		},
	);
});

describe("check-config backend check", () => {
	let instance: TestInstance | undefined;
	afterEach(async () => {
		await instance?.close();
		instance = undefined;
	});

	it("starts one Sandbox of the default Sandbox environment, runs git --version in it and prints working", async () => {
		instance = await TestInstance.start({ boot: false });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toMatch(/Sandbox backend local, environment default: working, git version \d/);
		expect(output.code).toBe(0);
	});

	it("prints failing with the error and exits 1 when the Docker daemon cannot be reached", async () => {
		instance = await TestInstance.start({ boot: false, config: dockerHost({ docker_host: "unix:///nonexistent/open-ship-docker.sock" }) });

		const output = await instance.checkConfigOutput();

		expect(output.stdout).toMatch(/Sandbox backend docker on unix:\/\/\/nonexistent\/open-ship-docker\.sock, environment default: failing: \S+/);
		expect(output.code).toBe(1);
	});

	it("leaves the backend check out with --skip-sandbox", async () => {
		instance = await TestInstance.start({ boot: false, config: dockerHost({ docker_host: "unix:///nonexistent/open-ship-docker.sock" }) });

		const output = await instance.checkConfigOutput({ skipSandbox: true });

		expect(output.stdout).toContain("Sandbox backend docker on unix:///nonexistent/open-ship-docker.sock: not checked (--skip-sandbox)");
		expect(output.code).toBe(0);
	});
});

const dockerAvailable = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const opensslAvailable = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
const DOCKER_SOCKET = "/var/run/docker.sock";
const canProxy = dockerAvailable && opensslAvailable && existsSync(DOCKER_SOCKET);
const DOCKER_IMAGE = process.env.OPEN_SHIP_TEST_DOCKER_IMAGE ?? "node:22-bookworm";

/**
 * Point the Instance environment at a daemon that does not exist, so a docker command that does not use
 * `sandbox.docker_host` fails. Returns the function that restores it.
 */
function hideLocalDaemon(): () => void {
	const saved = process.env.DOCKER_HOST;
	process.env.DOCKER_HOST = "unix:///nonexistent/open-ship-instance-default.sock";
	return () => {
		if (saved === undefined) delete process.env.DOCKER_HOST;
		else process.env.DOCKER_HOST = saved;
	};
}

/**
 * A TLS endpoint in front of the local Docker socket, as a remote Docker host on tcp:// with TLS looks to the docker
 * CLI. It takes only clients with a certificate from its own CA. `certDir` holds the client files.
 */
async function tlsDockerProxy(folder: string): Promise<{ url: string; certDir: string; connections: () => number; close(): Promise<void> }> {
	const ca = join(folder, "ca");
	const certDir = join(folder, "client-certs");
	await mkdir(ca, { recursive: true });
	await mkdir(certDir, { recursive: true });
	const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: folder, stdio: "ignore" });
	openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(ca, "ca-key.pem"), "-out", join(ca, "ca.pem"), "-days", "1", "-subj", "/CN=open-ship-test-ca");
	const sign = async (name: string, ext: string) => {
		await writeFile(join(ca, `${name}.ext`), ext);
		openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", join(ca, `${name}-key.pem`), "-out", join(ca, `${name}.csr`), "-subj", `/CN=${name}`);
		openssl("x509", "-req", "-in", join(ca, `${name}.csr`), "-CA", join(ca, "ca.pem"), "-CAkey", join(ca, "ca-key.pem"), "-CAcreateserial", "-out", join(ca, `${name}.pem`), "-days", "1", "-extfile", join(ca, `${name}.ext`));
	};
	await sign("server", "subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n");
	await sign("client", "extendedKeyUsage=clientAuth\n");
	await writeFile(join(certDir, "ca.pem"), await readFile(join(ca, "ca.pem")));
	await writeFile(join(certDir, "cert.pem"), await readFile(join(ca, "client.pem")));
	await writeFile(join(certDir, "key.pem"), await readFile(join(ca, "client-key.pem")));

	let connections = 0;
	const sockets = new Set<Socket>();
	const server: Server = createServer(
		{
			key: await readFile(join(ca, "server-key.pem")),
			cert: await readFile(join(ca, "server.pem")),
			ca: await readFile(join(ca, "ca.pem")),
			requestCert: true,
			rejectUnauthorized: true,
			// The docker CLI closes its write side after an exec starts, and still reads the output.
			allowHalfOpen: true,
		},
		(client) => {
			connections++;
			const daemon = connect(DOCKER_SOCKET);
			for (const s of [client, daemon]) {
				sockets.add(s);
				s.on("error", () => s.destroy());
				s.on("close", () => sockets.delete(s));
			}
			daemon.on("close", () => client.destroy());
			client.pipe(daemon).pipe(client);
		},
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	return {
		url: `tcp://127.0.0.1:${port}`,
		certDir,
		connections: () => connections,
		close: () =>
			new Promise<void>((resolve) => {
				for (const s of sockets) s.destroy();
				server.close(() => resolve());
			}),
	};
}

describe("Steward on a remote Docker host", () => {
	let instance: TestInstance | undefined;
	let proxy: Awaited<ReturnType<typeof tlsDockerProxy>> | undefined;
	let folder: string | undefined;
	let restore: (() => void) | undefined;
	let containers: SandboxContainers | undefined;
	afterEach(async () => {
		restore?.();
		restore = undefined;
		await instance?.close();
		instance = undefined;
		await proxy?.close();
		proxy = undefined;
		// A failed test can leave its container: remove it, so it does not run on.
		containers?.removeLeft();
		containers = undefined;
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
	});

	if (!canProxy) console.warn("Docker or openssl is not available, so the remote Docker host test is skipped.");

	it.skipIf(!canProxy)(
		"runs a round and pushes through a tcp:// docker_host with TLS, and no Sandbox command sees the cert folder",
		async () => {
			containers = SandboxContainers.watch();
			folder = await mkdtemp(join(tmpdir(), "open-ship-remote-docker-"));
			proxy = await tlsDockerProxy(folder);
			restore = hideLocalDaemon();
			instance = await TestInstance.start({
				config: dockerHost({ docker_host: proxy.url, docker_cert_dir: proxy.certDir, image: DOCKER_IMAGE }),
			});
			const check = await instance.checkConfigOutput();
			expect(check.stdout).toMatch(new RegExp(`Sandbox backend docker on ${proxy.url}, environment default: working, git version \\d`));
			const afterCheck = proxy.connections();
			expect(afterCheck).toBeGreaterThan(0);

			const pr = await failingPullRequest(instance, 41);
			const key = (await readFile(join(proxy.certDir, "key.pem"), "utf8")).split("\n")[1]!;
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", {
				command: `env; test -e '${proxy.certDir}' && echo cert-folder-seen || echo no-cert-folder`,
			});
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "edit", {
				path: "src/sum.ts",
				edits: [{ oldText: "let total = 1;", newText: "let total = 0;" }],
			});
			instance.steward.replyWithToolCall("push", { message: "Start the sum at 0" });
			instance.steward.replyWithToolCall("finish_steward", { summary: "Fixed on the remote Docker host." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, 120_000);

			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("no-cert-folder") });
			expect(seen[0]!.text).not.toContain("DOCKER_");
			expect(seen[0]!.text).not.toContain(key);
			const commits = await instance.forge.commitsSince("acme/app", pr.headRef, pr.headSha);
			expect(commits).toHaveLength(1);
			expect(commits[0]).toMatchObject({ subject: "Start the sum at 0", parents: [pr.headSha] });
			expect(await instance.forge.fileAt("acme/app", commits[0]!.sha, "src/sum.ts")).toContain("let total = 0;");
			expect(proxy.connections()).toBeGreaterThan(afterCheck);
			// The round removes its Sandbox through the remote host after the push comment: the Instance stops only after that.
			expect(await containers.gone()).toEqual([]);
		},
		180_000,
	);
});

const SSHD = "/usr/bin/sshd";
const canSsh = dockerAvailable && existsSync(SSHD) && spawnSync("ssh-keygen", ["-?"], { stdio: "ignore" }).error === undefined;

/**
 * An sshd of the test user on a local port, as a remote Docker host on ssh:// looks to the docker CLI: the docker CLI
 * runs `docker system dial-stdio` over it. Only the key in `keyFile` can sign in.
 */
async function localSshd(folder: string): Promise<{ url: string; keyFile: string; close(): Promise<void> }> {
	const keygen = (path: string) => execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path], { stdio: "ignore" });
	keygen(join(folder, "host_key"));
	keygen(join(folder, "client_key"));
	await writeFile(join(folder, "authorized_keys"), await readFile(join(folder, "client_key.pub")));
	const port = 20_000 + Math.floor(Math.random() * 20_000);
	await writeFile(
		join(folder, "sshd_config"),
		[
			`Port ${port}`,
			"ListenAddress 127.0.0.1",
			`HostKey ${join(folder, "host_key")}`,
			`AuthorizedKeysFile ${join(folder, "authorized_keys")}`,
			"PasswordAuthentication no",
			"KbdInteractiveAuthentication no",
			"StrictModes no",
			"UsePAM no",
			"PidFile none",
			"",
		].join("\n"),
	);
	const child: ChildProcess = spawn(SSHD, ["-D", "-e", "-f", join(folder, "sshd_config")], { stdio: "ignore" });
	// sshd listens within a moment; the docker CLI retries nothing, so wait for the port.
	for (let i = 0; i < 50; i++) {
		const open = await new Promise<boolean>((resolve) => {
			const s = connect(port, "127.0.0.1", () => (s.destroy(), resolve(true)));
			s.on("error", () => resolve(false));
		});
		if (open) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return {
		url: `ssh://${userInfo().username}@127.0.0.1:${port}`,
		keyFile: join(folder, "client_key"),
		close: async () => {
			child.kill();
		},
	};
}

describe("Steward on a remote Docker host over ssh", () => {
	let instance: TestInstance | undefined;
	let sshd: Awaited<ReturnType<typeof localSshd>> | undefined;
	let folder: string | undefined;
	let restore: (() => void) | undefined;
	let containers: SandboxContainers | undefined;
	afterEach(async () => {
		restore?.();
		restore = undefined;
		await instance?.close();
		instance = undefined;
		await sshd?.close();
		sshd = undefined;
		// A failed test can leave its container: remove it, so it does not run on.
		containers?.removeLeft();
		containers = undefined;
		if (folder) await rm(folder, { recursive: true, force: true });
		folder = undefined;
	});

	if (!canSsh) console.warn("Docker or sshd is not available, so the ssh:// remote Docker host test is skipped.");

	it.skipIf(!canSsh)(
		"runs a round through an ssh:// docker_host with the key file, and no Sandbox command sees the key",
		async () => {
			containers = SandboxContainers.watch();
			folder = await mkdtemp(join(tmpdir(), "open-ship-ssh-docker-"));
			sshd = await localSshd(folder);
			restore = hideLocalDaemon();
			instance = await TestInstance.start({
				config: dockerHost({ docker_host: sshd.url, docker_ssh_key_file: sshd.keyFile, image: DOCKER_IMAGE }),
			});
			const check = await instance.checkConfigOutput();
			expect(check.stdout).toMatch(new RegExp(`Sandbox backend docker on ${sshd.url}, environment default: working, git version \\d`));
			// The first connection recorded the host key on the data volume.
			expect(await readFile(join(instance.dataDir, "docker-ssh", "known_hosts"), "utf8")).toContain("ssh-ed25519");

			const pr = await failingPullRequest(instance, 42);
			const key = (await readFile(sshd.keyFile, "utf8")).split("\n")[1]!;
			const seen: ToolResultSeen[] = [];
			instance.steward.replyWithToolCall("bash", {
				command: `env; test -e '${sshd.keyFile}' && echo key-seen || echo no-key`,
			});
			instance.steward.replyWithToolCallAfter((s) => seen.push(s), "finish_steward", { summary: "Looked on the remote Docker host." });

			await instance.sendComment(pr, "@open-ship steward");
			await instance.forge.waitFor((f) => f.comments(pr.repo, pr.number).length > 0 && instance!.steward.pending === 0, 120_000);

			expect(seen[0]).toMatchObject({ toolName: "bash", isError: false, text: expect.stringContaining("no-key") });
			expect(seen[0]!.text).not.toContain("DOCKER_");
			expect(seen[0]!.text).not.toContain(key);
			// The round removes its Sandbox through the remote host after its comment: the Instance stops only after that.
			expect(await containers.gone()).toEqual([]);
		},
		180_000,
	);
});

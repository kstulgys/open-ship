// The Instance stack (alchemy.run.ts): the resources that each host declares, the protected stages, and the secrets that
// the stack copies to the server. The tests evaluate the stack with test/stack/declared.ts, as a plan starts, so they
// need no cloud token and no Docker. test/stack/smoke.sh deploys the docker host for real.
import { spawn } from "node:child_process";
import { readdir, readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { caddyfile, sslipDomain, unitFile } from "../stack/hetzner-container.ts";
import { stageInProtectedList, secretNames } from "../stack/host.ts";

const REPO = resolve(import.meta.dirname, "..");
/** The image of the fly and hetzner hosts when OPEN_SHIP_IMAGE is not set: the release image of this version. */
const RELEASE_IMAGE = `ghcr.io/kstulgys/open-ship:${JSON.parse(await readFile(join(REPO, "package.json"), "utf8")).version}`;

/** Secret values of the deploy environment. None of them may appear in the declared resources. */
const SECRETS = {
	ANTHROPIC_API_KEY: "plan-model-key-7f3a",
	GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\nplan-app-key-91c2\n-----END RSA PRIVATE KEY-----\n",
	GITHUB_WEBHOOK_SECRET: "plan-webhook-secret-44d0",
	OPEN_SHIP_SIGN_IN_KEY: "plan-sign-in-key-e815",
};

interface Declared {
	type: string;
	id: string;
	removalPolicy: string;
	props: Record<string, unknown>;
}

let folder: string;
beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "open-ship-stack-"));
});
afterAll(async () => {
	await rm(folder, { recursive: true, force: true });
});

/** The resources that the stack declares for `stage` with the deploy environment `env`. */
function declare(stage: string, env: Record<string, string>): Promise<{ resources: Declared[]; text: string }> {
	const inherited = Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !/^(OPEN_SHIP_|ALCHEMY_|FLY_|HCLOUD_)/.test(key) && !(key in SECRETS)),
	);
	return new Promise((done, failed) => {
		// The folder of the run has no .env, so only this environment counts.
		const child = spawn("bun", [join(REPO, "test/stack/declared.ts"), stage], {
			cwd: folder,
			env: {
				...inherited,
				ALCHEMY_DIR: join(folder, ".alchemy"),
				ALCHEMY_STATE_PASSPHRASE: "instance-stack-test-passphrase",
				OPEN_SHIP_CONFIG: join(REPO, "open-ship.example.yml"),
				...SECRETS,
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (err += chunk));
		child.on("close", (code) => {
			if (code !== 0) return failed(new Error(`declared.ts exited with ${code}: ${err}${out}`));
			const text = out.trim().split("\n").at(-1)!;
			done({ resources: JSON.parse(text), text: out + err });
		});
	});
}

const types = (resources: Declared[]) => resources.map((resource) => resource.type).sort();
const one = (resources: Declared[], type: string) => {
	const found = resources.filter((resource) => resource.type === type);
	expect(found, type).toHaveLength(1);
	return found[0]!;
};

function expectNoSecretValue(text: string) {
	for (const [name, value] of Object.entries(SECRETS)) {
		expect(text.includes(value), `the value of ${name}`).toBe(false);
		expect(text.includes("plan-app-key-91c2"), "a line of the GitHub App key").toBe(false);
	}
}

describe("The fly host", () => {
	it("plans one Machine with one volume on the data folder, and each secret as a secret of the App", async () => {
		const { resources, text } = await declare("plan", { OPEN_SHIP_HOST: "fly", FLY_API_TOKEN: "fake-fly-token" });

		expect(types(resources)).toEqual([
			"Fly.App",
			"Fly.IpAssignment",
			"Fly.IpAssignment",
			"Fly.Machine",
			"Fly.Secret",
			"Fly.Secret",
			"Fly.Secret",
			"Fly.Secret",
		]);
		const machine = one(resources, "Fly.Machine");
		expect(machine.props).toMatchObject({ count: 1, mounts: [{ path: "/data", sizeGb: 1 }], image: RELEASE_IMAGE });
		expect(Object.keys(machine.props.env as object).sort()).toEqual(["OPEN_SHIP_CONFIG", "OPEN_SHIP_CONFIG_YAML"]);
		const secrets = resources.filter((resource) => resource.type === "Fly.Secret").map((resource) => resource.props);
		expect(secrets.map((secret) => secret.name).sort()).toEqual(Object.keys(SECRETS).sort());
		expect(secrets.every((secret) => JSON.stringify(secret.value) === '{"redacted":true}')).toBe(true);
		expectNoSecretValue(text);
	});

	it("takes the region and the image from the deploy environment", async () => {
		const { resources } = await declare("plan", { OPEN_SHIP_HOST: "fly", FLY_API_TOKEN: "fake", OPEN_SHIP_REGION: "ams", OPEN_SHIP_IMAGE: "ghcr.io/acme/open-ship:dev" });

		expect(one(resources, "Fly.Machine").props).toMatchObject({ region: "ams", image: "ghcr.io/acme/open-ship:dev" });
	});
});

describe("The hetzner host", () => {
	it("plans one server and one volume, with no secret in the user data and each secret Redacted", async () => {
		const { resources, text } = await declare("plan", { OPEN_SHIP_HOST: "hetzner", HCLOUD_TOKEN: "fake-hcloud-token" });

		expect(types(resources)).toEqual(["Hetzner.Server", "Hetzner.Volume", "OpenShip.HostedContainer"]);
		const server = one(resources, "Hetzner.Server");
		expect(server.props).toMatchObject({ image: "ubuntu-24.04", location: "nbg1" });
		expect(server.props.userData).toContain("install -y docker.io");
		expect(one(resources, "Hetzner.Volume").props).toMatchObject({ format: "ext4", server: { resource: "InstanceServer" } });
		const container = one(resources, "OpenShip.HostedContainer").props;
		expect(container).toMatchObject({ image: RELEASE_IMAGE, port: 3000, domain: { output: true } });
		const environment = container.environment as Record<string, unknown>;
		for (const name of Object.keys(SECRETS)) expect(environment[name], name).toEqual({ redacted: true });
		expectNoSecretValue(text);
	});

	// GitHub sends webhooks to the Instance, and the dashboard sign-in needs HTTPS. Caddy gets a certificate for the domain.
	it("serves HTTPS at the domain that OPEN_SHIP_DOMAIN names", async () => {
		const { resources } = await declare("plan", { OPEN_SHIP_HOST: "hetzner", HCLOUD_TOKEN: "fake", OPEN_SHIP_DOMAIN: "open-ship.example.com" });

		expect(one(resources, "OpenShip.HostedContainer").props).toMatchObject({ domain: "open-ship.example.com" });
	});

	it("names the server under sslip.io when OPEN_SHIP_DOMAIN is not set", () => {
		expect(sslipDomain("203.0.113.7")).toBe("203-0-113-7.sslip.io");
	});

	it("gives Caddy a site for the domain that sends each request to the process on the server", () => {
		expect(caddyfile("203-0-113-7.sslip.io")).toBe(
			["203-0-113-7.sslip.io {", "\treverse_proxy 127.0.0.1:3000 {", "\t\tflush_interval -1", "\t}", "}", ""].join("\n"),
		);
	});

	// Only Caddy reaches the process: the port of the process is open on 127.0.0.1 of the server, not on its public address.
	it("publishes the port of the process on 127.0.0.1 of the server only", () => {
		expect(unitFile({ image: "ghcr.io/acme/open-ship:dev", port: 8080 })).toContain("-p 127.0.0.1:3000:8080 ");
	});

	it("puts the server in the location of OPEN_SHIP_REGION, and the volume with it", async () => {
		const { resources } = await declare("plan", { OPEN_SHIP_HOST: "hetzner", HCLOUD_TOKEN: "fake", OPEN_SHIP_REGION: "hel1" });

		expect(one(resources, "Hetzner.Server").props).toMatchObject({ location: "hel1" });
		// A volume with a server and no location is made in the location of the server.
		expect(one(resources, "Hetzner.Volume").props.location).toBeUndefined();
	});
});

describe("OPEN_SHIP_HOST", () => {
	it("stops the deploy with a message that names the variable when the host is unknown", async () => {
		const result = await declare("plan", { OPEN_SHIP_HOST: "aws" }).then(
			() => "evaluated",
			(error: Error) => error.message,
		);

		expect(result).toMatch(/OPEN_SHIP_HOST/);
		expect(result).toMatch(/aws/);
	});
});

describe("The docker host", () => {
	it("plans the image of the repo's Dockerfile, one container and one volume on the data folder", async () => {
		const { resources, text } = await declare("plan", { OPEN_SHIP_HOST: "docker", OPEN_SHIP_PORT: "3080" });

		expect(types(resources)).toEqual(["Docker.Container", "Docker.Image", "Docker.Volume"]);
		expect(one(resources, "Docker.Image").props).toMatchObject({ build: { context: REPO } });
		expect(one(resources, "Docker.Container").props).toMatchObject({
			ports: [{ external: 3080, internal: 3000 }],
			volumes: expect.arrayContaining([expect.objectContaining({ containerPath: "/data" })]),
			start: true,
		});
		expectNoSecretValue(text);
	});

	// The docker Sandbox backend starts each Steward round in a container on the Docker of the machine, as compose.yaml does.
	it("mounts the Docker socket of the machine, with the group that OPEN_SHIP_DOCKER_GID names", async () => {
		const { resources } = await declare("plan", { OPEN_SHIP_HOST: "docker", OPEN_SHIP_DOCKER_GID: "990" });

		const container = one(resources, "Docker.Container").props;
		expect(container.volumes).toContainEqual({ hostPath: "/var/run/docker.sock", containerPath: "/var/run/docker.sock" });
		expect(container.groupAdd).toEqual(["990"]);
	});
});

describe("Protected stages", () => {
	it("protects prod and production when OPEN_SHIP_PROTECTED_STAGES is not set", () => {
		expect(["prod", "production", "dev", "smoke"].filter((stage) => stageInProtectedList(stage, undefined))).toEqual(["prod", "production"]);
	});

	it("protects the stages that OPEN_SHIP_PROTECTED_STAGES lists, and only those", () => {
		expect(["prod", "live", "acme"].filter((stage) => stageInProtectedList(stage, "live, acme"))).toEqual(["live", "acme"]);
		expect(stageInProtectedList("prod", "none")).toBe(false);
	});

	// A deploy or destroy that would delete a resource with the policy "protect" fails before it changes anything. On Fly
	// the Machine holds the volume, and a delete of the App deletes its volumes, so both are protected.
	it.each([
		["docker", ["Docker.Volume"]],
		["fly", ["Fly.App", "Fly.Machine"]],
		["hetzner", ["Hetzner.Volume"]],
	])("protect the resources that hold the data folder on the %s host, and only on a protected stage", async (host, holders) => {
		const env = { OPEN_SHIP_HOST: host, FLY_API_TOKEN: "fake", HCLOUD_TOKEN: "fake" };
		const protectedStage = await declare("prod", env);
		const otherStage = await declare("smoke", env);

		const policies = (resources: Declared[]) => resources.filter((resource) => resource.removalPolicy === "protect").map((resource) => resource.type).sort();
		expect(policies(protectedStage.resources)).toEqual(holders);
		expect(policies(otherStage.resources)).toEqual([]);
	});
});

describe("Secrets of the Instance config", () => {
	// The server opens the GitHub App of the setup page and the Subscription sign-ins with the sign-in key.
	it("names each variable of the example Instance config, the default sign-in key, and the default variables of the Sandbox backends", async () => {
		const yaml = await readFile(join(REPO, "open-ship.example.yml"), "utf8");
		expect(secretNames(yaml)).toEqual([
			"ANTHROPIC_API_KEY",
			"E2B_API_KEY",
			"GITHUB_APP_PRIVATE_KEY",
			"GITHUB_WEBHOOK_SECRET",
			"OPEN_SHIP_SIGN_IN_KEY",
			"REMOTE_SANDBOX_TOKEN",
			"SPRITES_TOKEN",
		]);
	});

	it("names the variables of credentials, sign-in keys, Sandbox tokens and Sandbox secrets", () => {
		const yaml = [
			"credentials:",
			"  openai: { type: api_key, env: OPENAI_KEY }",
			"sign_in_key_env: SIGN_IN_KEY",
			"dashboard:",
			"  proxy_secret_env: PROXY_SECRET",
			"sandbox:",
			"  sprites: { token_env: MY_SPRITES }",
			"  repo_secrets: [NPM_TOKEN]",
			"  environments:",
			"    default: { secrets: [PYPI_TOKEN] }",
		].join("\n");
		expect(secretNames(yaml)).toEqual(expect.arrayContaining(["OPENAI_KEY", "SIGN_IN_KEY", "PROXY_SECRET", "MY_SPRITES", "NPM_TOKEN", "PYPI_TOKEN"]));
		expect(secretNames(yaml)).not.toContain("OPEN_SHIP_SIGN_IN_KEY");
	});
});

describe("The words of the stack", () => {
	// In GLOSSARY.md an Instance stack is one server and one volume, and a Control plane is only the cloud service.
	it("never call the Instance stack a cluster or a control plane", async () => {
		const files = ["alchemy.run.ts", ...(await readdir(join(REPO, "stack"))).map((name) => join("stack", name))];
		const found: string[] = [];
		for (const path of files) if (/cluster|control plane/i.test(await readFile(join(REPO, path), "utf8"))) found.push(path);

		expect(found).toEqual([]);
	});
});

describe("The program", () => {
	// Alchemy and Effect deploy the Instance; the process that serves it runs without them.
	it("imports no Alchemy or Effect module, and has neither as a dependency", async () => {
		const files = (await readdir(join(REPO, "src"), { recursive: true })).filter((path) => path.endsWith(".ts"));
		const importers: string[] = [];
		for (const path of files) {
			const source = await readFile(join(REPO, "src", path), "utf8");
			if (/from\s+["'](alchemy|@alchemy\.run\/[^"']+|effect|@effect\/[^"']+)(\/[^"']*)?["']/.test(source)) importers.push(path);
		}
		const pkg = JSON.parse(await readFile(join(REPO, "package.json"), "utf8")) as { dependencies: Record<string, string> };

		expect(files.length).toBeGreaterThan(50);
		expect(importers).toEqual([]);
		expect(Object.keys(pkg.dependencies).filter((name) => /^(alchemy|@alchemy\.run\/|effect|@effect\/)/.test(name))).toEqual([]);
	});
});

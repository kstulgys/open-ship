// An Instance stack that serves more than one Instance, as Open Ship Cloud runs one: each webhook reaches the Instance of
// its installation, and each Instance checks the signature with its own webhook secret.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { loadInstanceConfig } from "../src/instance-config/instance-config.ts";
import { InstanceConfigSource, type LoadedInstance, UnknownInstance } from "../src/program/config-source.ts";
import { type ControlPlane, rivetControlPlane } from "../src/program/control-plane.ts";
import { Deliveries } from "../src/program/deliveries.ts";
import { type InstanceId, instanceId } from "../src/program/instance-id.ts";
import { type ProgramServer, serveProgram } from "../src/program/serve.ts";
import { FakeForge } from "./harness/fake-forge.ts";
import { InMemoryControlPlane, inMemoryHosts } from "./harness/program-hosts.ts";
import { TestInstance } from "./harness/test-instance.ts";
import { pullRequestPayload, signPayload } from "./harness/webhooks.ts";

const ACME = instanceId("acme");
const GLOBEX = instanceId("globex");
/** The GitHub App installation and the webhook secret of each Instance on the stack. */
const INSTANCES = new Map<InstanceId, { installation: number; secret: string }>([
	[ACME, { installation: 1, secret: "acme-webhook-secret" }],
	[GLOBEX, { installation: 2, secret: "globex-webhook-secret" }],
]);

describe("An Instance stack with two Instances", () => {
	let folder: string;
	let forge: FakeForge;
	let stack: ProgramServer | undefined;
	let old: TestInstance | undefined;
	const delivered: Array<{ instance: InstanceId; repo: string }> = [];
	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), "open-ship-stack-"));
		forge = new FakeForge();
		delivered.length = 0;
		stack = await startStack(new InMemoryControlPlane().layer);
	});
	afterEach(async () => {
		await stack?.close();
		await old?.close();
		old = undefined;
		await forge.dispose();
		await rm(folder, { recursive: true, force: true });
	});

	async function startStack(controlPlane: Layer.Layer<ControlPlane>): Promise<ProgramServer> {
		return serveProgram({
			program: Layer.mergeAll(
				await sourceOf(folder),
				controlPlane,
				Layer.succeed(Deliveries, {
					deliver: (instance, delivery) =>
						Effect.sync(() => void delivered.push({ instance, repo: "repo" in delivery ? `${delivery.repo.owner}/${delivery.repo.name}` : "" })),
				}),
				inMemoryHosts({ instances: new Set(INSTANCES.keys()) }),
			),
			host: "127.0.0.1",
			port: 0,
		});
	}

	let pullRequests = 0;

	/** POST a `pull_request` delivery for `installation`, signed with `secret`. */
	async function deliver(url: string, installation: number, secret: string): Promise<{ status: number; body: string }> {
		const pr = forge.addPullRequest({ repo: "acme/app", number: ++pullRequests });
		const body = JSON.stringify({ ...pullRequestPayload("opened", pr), installation: { id: installation } });
		const response = await fetch(new URL("/webhooks/github", url), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": "pull_request",
				"x-github-delivery": crypto.randomUUID(),
				"x-hub-signature-256": await signPayload(secret, body),
			},
			body,
		});
		return { status: response.status, body: await response.text() };
	}

	it("hands each webhook to the Instance of its installation, which checks the signature with its own secret", async () => {
		const acme = await deliver(stack!.url, 1, "acme-webhook-secret");
		const forged = await deliver(stack!.url, 1, "globex-webhook-secret");
		const globex = await deliver(stack!.url, 2, "globex-webhook-secret");

		expect([acme.status, forged.status, globex.status]).toEqual([202, 401, 202]);
		expect(delivered).toEqual([
			{ instance: ACME, repo: "acme/app" },
			{ instance: GLOBEX, repo: "acme/app" },
		]);
	});

	it("gives a webhook for an installation with no Instance the answer that a single Instance gives to a Repo it does not serve", async () => {
		old = await TestInstance.start();
		const pr = old.forge.addPullRequest({ repo: "someone/else", number: 5 });
		const today = await old.sendPullRequest("opened", pr);

		const answer = await deliver(stack!.url, 3, "any-secret");

		expect(answer).toEqual({ status: today.status, body: "accepted" });
		expect(delivered).toEqual([]);
	});
});

describe("The health check on a Rivet control plane", () => {
	it("answers 200 while the Rivet engine answers its health check, and 503 once it stops", async () => {
		const folder = await mkdtemp(join(tmpdir(), "open-ship-stack-"));
		const engine = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => new Response(null, { status: new URL(request.url).pathname === "/health" ? 200 : 404 }) });
		const stack = await serveProgram({
			program: Layer.mergeAll(
				await sourceOf(folder),
				rivetControlPlane(`http://127.0.0.1:${engine.port}`),
				Layer.succeed(Deliveries, { deliver: () => Effect.void }),
			),
			host: "127.0.0.1",
			port: 0,
		});
		try {
			const healthz = async () => {
				const response = await fetch(new URL("/healthz", stack.url));
				return { status: response.status, body: await response.json() };
			};

			const up = await healthz();
			await engine.stop(true);
			const down = await healthz();

			expect(up).toEqual({ status: 200, body: { status: "ok" } });
			expect(down).toEqual({ status: 503, body: { status: "failing" } });
		} finally {
			await stack.close();
			await rm(folder, { recursive: true, force: true });
		}
	});
});

/** An Instance config source with the two Instances, each with its own Instance config file and webhook secret. */
async function sourceOf(folder: string): Promise<Layer.Layer<InstanceConfigSource>> {
	const loaded = new Map<InstanceId, LoadedInstance>();
	for (const [id, { secret }] of INSTANCES) {
		const config = { ...TestInstance.defaultConfig(), data_dir: `./${id}` };
		const path = join(folder, `${id}.yml`);
		await writeFile(path, stringify(config));
		const env = { GITHUB_APP_PRIVATE_KEY: "unused-in-tests", GITHUB_WEBHOOK_SECRET: secret, SCRIPTED_API_KEY: "scripted-key" };
		loaded.set(id, { kind: "ready", config: await loadInstanceConfig(path, env) });
	}
	return Layer.succeed(InstanceConfigSource, {
		byInstallation: (installation) =>
			Effect.succeed(Option.fromNullishOr([...INSTANCES].find(([, instance]) => instance.installation === installation)?.[0])),
		// Every page of the stack belongs to the first Instance.
		byHost: () => Effect.succeed(Option.some(ACME)),
		load: (instance) => {
			const found = loaded.get(instance);
			return found ? Effect.succeed(found) : Effect.fail(new UnknownInstance({ instance }));
		},
		started: () => Effect.void,
	});
}

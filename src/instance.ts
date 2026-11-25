// The Instance: one running Open Ship process. It wires the modules together and serves webhooks over HTTP.
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createDispatcher } from "./dispatcher/dispatcher.ts";
import { type Clock, type DurableRuntime, openDurableRuntime } from "./durable/durable.ts";
import { type Forge, type PullRequestRef, repoFullName } from "./forge/forge.ts";
import { readWebhook } from "./forge/webhooks.ts";
import { type Env, type InstanceConfig, loadInstanceConfig } from "./instance-config/instance-config.ts";
import { createInstanceModels, type CreateModelsOptions } from "./models/models.ts";
import { createRepoConfigCheck } from "./repo-config/config-check.ts";
import { createReviewEngine } from "./review/review.ts";
import { createSandboxBackend } from "./sandbox/sandbox.ts";
import { loadRepoConfig } from "./repo-config/repo-config.ts";
import { createSpendGuard, SpendLedger } from "./spend/spend.ts";
import { createStewardEngine } from "./steward/steward.ts";

export const WEBHOOK_PATH = "/webhooks/github";

export interface Instance {
	/** Base URL of the HTTP server. */
	readonly url: string;
	/** Stop serving and close storage. Unfinished Runs continue at the next boot. */
	close(): Promise<void>;
	/** The Spend ledger, read-only. */
	readonly spend: Pick<SpendLedger, "run" | "total" | "month">;
}

export interface StartInstanceOptions {
	readonly config: InstanceConfig;
	readonly forge: Forge;
	readonly extraProviders?: CreateModelsOptions["extraProviders"];
	readonly configSource?: string;
	readonly log?: (message: string, error?: unknown) => void;
	/** The clock that sets the month of the Spend ledger. Tests move it. */
	readonly now?: () => Date;
	/** The clock that sleeping Runs wake on; default the system clock. Tests move a clock forward. */
	readonly clock?: Clock;
}

/** Load the Instance config file, then start the Instance. Throws `InstanceConfigError` for an invalid config. */
export async function bootInstance(options: {
	readonly configPath: string;
	readonly env: Env;
	readonly forge: Forge | ((config: InstanceConfig) => Forge);
	readonly extraProviders?: CreateModelsOptions["extraProviders"];
	readonly log?: StartInstanceOptions["log"];
	readonly now?: StartInstanceOptions["now"];
	readonly clock?: Clock;
}): Promise<Instance> {
	const config = await loadInstanceConfig(options.configPath, options.env);
	const forge = typeof options.forge === "function" ? options.forge(config) : options.forge;
	return startInstance({
		config,
		forge,
		extraProviders: options.extraProviders,
		configSource: options.configPath,
		log: options.log,
		now: options.now,
		clock: options.clock,
	});
}

export async function startInstance(options: StartInstanceOptions): Promise<Instance> {
	const { config, forge } = options;
	const log = options.log ?? ((message, error) => console.error(message, error ?? ""));
	const models = await createInstanceModels(config, {
		extraProviders: options.extraProviders,
		source: options.configSource,
	});
	// A Review that resumes at boot can post before the durable runtime is open; it waits for it.
	let runtimeReady!: (runtime: DurableRuntime) => void;
	const opened = new Promise<DurableRuntime>((resolve) => {
		runtimeReady = resolve;
	});
	const review = createReviewEngine(forge, {
		checkoutDir: join(config.dataDir, "checkouts"),
		level: config.review.level,
		roles: new Set(config.modelRoles.keys()),
		onImportantFindings: async (pr, requestId) => steward.signal(await opened, pr, requestId, { type: "look" }),
	});
	const configCheck = createRepoConfigCheck(forge);
	const sandboxes = createSandboxBackend(config.sandbox, config.dataDir);
	const steward = createStewardEngine({ forge, sandboxes, dataDir: config.dataDir, triggerPhrase: config.triggerPhrase });
	const ledger = SpendLedger.open(config.dataDir, options.now);
	const spendGuard = createSpendGuard({
		ledger,
		instanceLimit: config.spendLimit,
		async repoLimits(repo, ref) {
			const [owner = "", name = ""] = repo.split("/");
			const loaded = await loadRepoConfig(forge, { owner, name }, ref);
			return loaded.kind === "ok" ? loaded.config.spendLimits : undefined;
		},
	});
	const runtime = await openDurableRuntime({
		dataDir: config.dataDir,
		models,
		workflows: [...review.workflows, ...steward.workflows, ...configCheck.workflows],
		outputs: [...review.outputs, ...steward.outputs],
		tools: steward.tools,
		workspaces: async (sandboxId) => (await sandboxes.open(sandboxId))?.target,
		onError: (report) => log("Durable runtime report", report),
		spend: { record: (entry) => ledger.record(entry), check: (account) => spendGuard.check(account) },
		clock: options.clock,
	});
	runtimeReady(runtime);
	const subscriptionKey = (pr: PullRequestRef) => `${repoFullName(pr.repo)}#${pr.number}/review-subscription`;
	const dispatcher = createDispatcher({
		repos: config.repos,
		triggerPhrase: config.triggerPhrase,
		forge,
		spend: spendGuard,
		targets: {
			startReview: (request) => review.start(runtime, request),
			checkRepoConfig: (request) => configCheck.start(runtime, request),
			reviewSubscribed: async (pr) => (await runtime.readRecord(subscriptionKey(pr))) === true,
			setReviewSubscription: (pr, subscribed) => runtime.writeRecord(subscriptionKey(pr), subscribed),
			startSteward: (request) => steward.request(runtime, request),
			signalSteward: (pr, deliveryId, event) => steward.signal(runtime, pr, deliveryId, event),
			stewardBaseMoved: (repo, branch, deliveryId) => steward.baseMoved(runtime, repo, branch, deliveryId),
		},
	});

	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			log("Request failed", error);
			if (!res.headersSent) res.writeHead(500).end("internal error");
		});
	});
	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const path = new URL(req.url ?? "/", "http://localhost").pathname;
		if (req.method !== "POST" || path !== WEBHOOK_PATH) {
			res.writeHead(404).end("not found");
			return;
		}
		const body = await readBody(req);
		const result = await readWebhook(config.github.webhookSecret, req.headers, body);
		if (!result.ok) {
			res.writeHead(result.status).end(result.reason);
			return;
		}
		await dispatcher.dispatch(result.event);
		res.writeHead(202).end("accepted");
	}

	try {
		await listen(server, config.server.port, config.server.host);
	} catch (error) {
		await runtime.close();
		ledger.close();
		throw error;
	}
	const address = server.address() as AddressInfo;
	const host = address.family === "IPv6" ? `[${address.address}]` : address.address;

	return {
		url: `http://${host}:${address.port}`,
		async close() {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
			await runtime.close();
			ledger.close();
		},
		spend: ledger,
	};
}

function listen(server: Server, port: number, host: string): Promise<void> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});
}

async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}
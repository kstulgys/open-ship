// The Instance: one running Open Ship process. It wires the modules together and serves webhooks over HTTP.
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createApprovalsEngine } from "./approvals/approvals.ts";
import { createClassifierEngine } from "./approvals/classifiers.ts";
import { createDashboard, type Dashboard } from "./dashboard/dashboard.ts";
import { createDispatcher } from "./dispatcher/dispatcher.ts";
import { type Clock, type DurableRuntime, openDurableRuntime, storageAnswers } from "./durable/durable.ts";
import { type Forge, type ForgeSignIn, openerOf, type PullRequestRef, repoFullName } from "./forge/forge.ts";
import { createGitHubSignIn } from "./forge/github-sign-in.ts";
import { readSetupState, SETUP_PATH, startSetupState } from "./forge/setup-page.ts";
import { readWebhook } from "./forge/webhooks.ts";
import {
	type Env,
	type InstanceConfig,
	instanceConfigSource,
	loadInstanceConfig,
	repoConfigCheckOptions,
	repoConfigOptions,
	REVIEW_LEVELS,
	type ReviewLevel,
	type SandboxEnvironment,
} from "./instance-config/instance-config.ts";
import { createInstanceModels, type CreateModelsOptions } from "./models/models.ts";
import { createRepoConfigCheck } from "./repo-config/config-check.ts";
import { createReviewEngine, type ReviewRequest, reviewRunName } from "./review/review.ts";
import { descriptorOf, resolveEnvironment } from "./sandbox/environment.ts";
import { createSandboxBackend } from "./sandbox/sandbox.ts";
import { repoConfigLoader } from "./repo-config/repo-config.ts";
import { errorText, ForgeAccessError } from "./shared/errors.ts";
import { createSpendGuard, SpendLedger } from "./spend/spend.ts";
import { createStewardEngine } from "./steward/steward.ts";

export const WEBHOOK_PATH = "/webhooks/github";
export const HEALTH_PATH = "/healthz";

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
	/** Dashboard sign-in. Default: GitHub OAuth through the GitHub App. */
	readonly signIn?: ForgeSignIn;
	/** The clock that sleeping Runs wake on; default the system clock. Tests move a clock forward. */
	readonly clock?: Clock;
}

/**
 * Load the Instance config from `OPEN_SHIP_CONFIG_YAML` or the config file, then start the Instance. Throws
 * `InstanceConfigError` for an invalid config.
 */
export async function bootInstance(options: {
	readonly configPath: string;
	readonly env: Env;
	readonly forge: Forge | ((config: InstanceConfig) => Forge);
	readonly extraProviders?: CreateModelsOptions["extraProviders"];
	readonly log?: StartInstanceOptions["log"];
	readonly now?: StartInstanceOptions["now"];
	readonly signIn?: ForgeSignIn;
	readonly clock?: Clock;
	/** Where an Instance in setup state listens when its config has no `server` block. Tests use port 0. */
	readonly defaultServer?: { readonly host?: string; readonly port?: number };
}): Promise<Instance> {
	// With no GitHub App in the Instance config, the Instance serves only the setup page and the health check.
	const setup = await readSetupState(options.configPath, options.env, options.defaultServer);
	if (setup) {
		const server = await startSetupState(setup, { log: options.log ?? defaultLog, healthPath: HEALTH_PATH });
		return {
			url: server.url,
			close: () => server.close(),
			get spend(): Instance["spend"] {
				throw new Error("The Instance waits for setup and has no Spend ledger");
			},
		};
	}
	const config = await loadInstanceConfig(options.configPath, options.env);
	const forge = typeof options.forge === "function" ? options.forge(config) : options.forge;
	return startInstance({
		config,
		forge,
		extraProviders: options.extraProviders,
		configSource: instanceConfigSource(options.configPath, options.env),
		log: options.log,
		now: options.now,
		signIn: options.signIn,
		clock: options.clock,
	});
}

export async function startInstance(options: StartInstanceOptions): Promise<Instance> {
	const { config, forge } = options;
	const log = options.log ?? defaultLog;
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
		// A finished Review can change the result of `open-ship/code_review`, so the Policy is evaluated again, unless the
		// Instance config turns Approvals off.
		onDone: async (pr, headSha, runName) =>
			config.agents.approvals ? approvals.afterReview(await opened, pr, headSha, runName) : undefined,
		onReviewed: (runName, repo, level) => ledger.recordReview(runName, repo, level),
		onImportantFindings: async (pr, requestId) => steward.signal(await opened, pr, requestId, { type: "look" }),
	});
	// The Repo config of a Repo at a ref, with the Default Repo config and the rules that the Instance config adds, such as
	// `steward.sandbox` with `sandbox.repo_environments`.
	const repoConfigOf = repoConfigLoader(forge, config.repoDefaults, repoConfigOptions(config.sandbox));
	const configCheck = createRepoConfigCheck(forge, repoConfigCheckOptions(config.sandbox));
	const classifiers = createClassifierEngine(forge, {
		checkoutDir: join(config.dataDir, "checkouts"),
		roles: new Set(config.modelRoles.keys()),
		// A stored Classifier result can change the Approvals Check, so the Policy is evaluated again.
		onDone: async (pr, headSha, runName) =>
			config.agents.approvals ? approvals.afterClassifier(await opened, pr, headSha, runName) : undefined,
	});
	const approvals = createApprovalsEngine(forge, {
		on: config.agents.approvals,
		evaluate: async (request) => approvals.start(await opened, request),
		wakeSteward: async (pr, requestId, event) => steward.signal(await opened, pr, requestId, event),
		// A custom Classifier runs on the Approvals Spend limit; at the limit it has no result.
		async startClassifier(request) {
			const loaded = await repoConfigOf(request.pr.repo, request.baseRef);
			const limits = loaded.kind === "ok" ? loaded.config.spendLimits : undefined;
			const account = { agent: "approvals" as const, repo: repoFullName(request.pr.repo), pullRequest: request.pr.number, baseRef: request.baseRef };
			// The Durable runtime checks the Spend only when the Instance Credential may pay for the run.
			const started = await classifiers.start(await opened, request, async () => (await spendGuard.check(account, limits)) !== undefined);
			return started !== "spend-stopped";
		},
		// A Policy that reads `open-ship/code_review` starts the Review it needs, but only where the Repo config allows an
		// automatic Review (a Repo config, a trigger other than manual, no draft, no fork) and no Spend limit is reached.
		// Otherwise the Classifier has no result until a person asks for a Review. With Review off in the Instance config,
		// it has no result. A Policy that asks for a Review level gets a Review at that level, or at the Repo config level
		// when that is deeper, and it replaces a Review that ran below it on the same Check.
		async requestReview(ref, headSha, asked) {
			if (!config.agents.review) return false;
			const pr = await forge.getPullRequest(ref);
			if (!pr.open || pr.headSha !== headSha) return false;
			const loaded = await repoConfigOf(ref.repo, pr.baseRef);
			if (loaded.kind !== "ok") return false;
			const repoConfig = loaded.config;
			const fork = pr.headRepo.toLowerCase() !== repoFullName(ref.repo).toLowerCase();
			if (repoConfig.review.trigger === "manual" || pr.draft || fork) return false;
			const account = { agent: "review" as const, repo: repoFullName(ref.repo), pullRequest: ref.number, baseRef: pr.baseRef };
			const request: ReviewRequest = {
				repo: ref.repo,
				pullRequest: {
					number: pr.number,
					title: pr.title,
					body: pr.body,
					draft: pr.draft,
					fork,
					author: pr.author,
					authorIsBot: pr.authorIsBot,
					headRef: pr.headRef,
					headSha: pr.headSha,
					baseRef: pr.baseRef,
					baseSha: pr.baseSha,
				},
				deliveryId: `${repoFullName(ref.repo)}#${ref.number}/approvals/${headSha}${asked ? `/${asked.level}${asked.replaces ? `/after-${asked.replaces}` : ""}` : ""}`,
				level: asked ? deeper(asked.level, repoConfig.review.level ?? config.review.level) : repoConfig.review.level,
				// A Review at an asked level starts even when one of the head commit ran, and writes the same Check.
				trigger: asked ? "command" : "automatic",
				...(asked && { check: reviewRunName(ref.repo, ref.number, headSha) }),
				// The opener of the pull request pays, as for any automatic Review.
				payer: openerOf(pr),
			};
			// A Review that the Spend left cannot pay for is skipped with a Check that gives the Classifier no result.
			const spendStopped = async () => {
				const reviewLevel = request.level ?? config.review.level;
				const stop = await spendGuard.check(account, repoConfig.spendLimits, { reviewLevel });
				if (stop?.skip) await review.skip(request, stop);
				return stop !== undefined;
			};
			const started = await review.start(await opened, request, spendStopped);
			return started !== "spend-stopped";
		},
	});
	if (config.sandbox.backend === "local") {
		log(
			`WARNING: sandbox.backend is local. Steward sessions run model commands on this host as the Instance user, with no isolation. ` +
				`That code can read the data folder (${config.dataDir}) and the Instance environment, including the GitHub App private key. ` +
				"Use the docker backend outside development and tests.",
		);
		const offline = [...config.sandbox.environments.values()].filter((e) => e.network === "off").map((e) => e.name);
		if (offline.length > 0) {
			log(`WARNING: The local backend cannot turn the network off (Sandbox environment ${offline.join(", ")}). Its commands keep the network of the host.`);
		}
	}
	// The Sandbox environments of the Instance config, and the ones that Repo configs define (`steward.sandbox`), which
	// the Steward adds when it chooses the environment of a round. Only an `open` that gets no environment reads them.
	const environments = new Map(config.sandbox.environments);
	const sandboxes = createSandboxBackend({ ...config.sandbox, environments }, config.dataDir, options.clock);
	const steward = createStewardEngine({
		forge,
		sandboxes,
		dataDir: config.dataDir,
		triggerPhrase: config.triggerPhrase,
		roles: new Set(config.modelRoles.keys()),
		log,
		sandbox: config.sandbox,
		addEnvironment: (environment) => environments.set(environment.name, environment),
		repoConfigOf,
	});
	const ledger = SpendLedger.open(config.dataDir, options.now);
	const spendGuard = createSpendGuard({
		ledger,
		instanceLimit: config.spendLimit,
		async repoLimits(repo, ref) {
			const [owner = "", name = ""] = repo.split("/");
			const loaded = await repoConfigOf({ owner, name }, ref);
			return loaded.kind === "ok" ? loaded.config.spendLimits : undefined;
		},
	});
	const runtime = await openDurableRuntime({
		dataDir: config.dataDir,
		models,
		workflows: [...review.workflows, ...steward.workflows, ...configCheck.workflows, ...approvals.workflows, ...classifiers.workflows],
		outputs: [...review.outputs, ...steward.outputs, ...classifiers.outputs],
		tools: [...steward.tools, ...classifiers.tools],
		// The Sandbox environment of the round, with the values of now. A workspace from before the descriptor existed, or
		// one whose environment the Instance config no longer has, gets no Sandbox.
		workspaces: async (sandboxId, environment) => {
			const descriptor = descriptorOf(environment);
			if (!descriptor) return undefined;
			let resolved: SandboxEnvironment;
			try {
				resolved = resolveEnvironment(config.sandbox, descriptor);
			} catch (error) {
				log(`Sandbox ${sandboxId}: ${errorText(error)}`);
				return undefined;
			}
			return (await sandboxes.open(sandboxId, resolved))?.target;
		},
		onError: (report) => {
			const access = forgeAccessErrorOf(report);
			if (access) log(`${access.message}. The Run stopped; the next event starts it again.`);
			else log("Durable runtime report", report);
		},
		spend: { record: (entry) => ledger.record(entry), check: (account) => spendGuard.check(account) },
		clock: options.clock,
		mySignInUrl: `${config.dashboard?.publicUrl ?? ""}/me/sign-in`,
	});
	runtimeReady(runtime);
	const subscriptionKey = (pr: PullRequestRef) => `${repoFullName(pr.repo)}#${pr.number}/review-subscription`;
	const dispatcher = createDispatcher({
		repos: config.repos,
		repoConfigOf,
		agents: config.agents,
		tips: config.tips,
		triggerPhrase: config.triggerPhrase,
		forge,
		spend: spendGuard,
		reviewLevel: config.review.level,
		log: (message) => log(message),
		targets: {
			startReview: (request, spendStopped) => review.start(runtime, request, spendStopped),
			skipReview: (request, stop) => review.skip(request, stop),
			checkRepoConfig: (request) => configCheck.start(runtime, request),
			evaluateApprovals: (request) => approvals.start(runtime, request),
			stampMergeGroup: (request) => approvals.stampMergeGroup(runtime, request),
			policyChanged: (request) => approvals.policyChanged(runtime, request),
			async reviewSubscription(pr) {
				// The record holds the login of the commenter; `true` is a subscription from before the Payer existed.
				const value = await runtime.readRecord(subscriptionKey(pr));
				if (typeof value === "string") return { payer: value };
				return value === true ? {} : undefined;
			},
			setReviewSubscription: (pr, payer) => runtime.writeRecord(subscriptionKey(pr), payer ?? false),
			startSteward: (request, spendStopped) => steward.request(runtime, request, spendStopped),
			signalSteward: (pr, deliveryId, event) => steward.signal(runtime, pr, deliveryId, event),
			stewardBaseMoved: (repo, branch, deliveryId) => steward.baseMoved(runtime, repo, branch, deliveryId),
		},
	});

	let dashboard: Dashboard | undefined;
	try {
		dashboard =
			config.dashboard &&
			(await createDashboard({
				settings: config.dashboard,
				dataDir: config.dataDir,
				repos: config.repos,
				forge,
				signIn: options.signIn ?? createGitHubSignIn(config.github),
				runs: runtime,
				spend: ledger,
				log,
				...(models.personalSignIns &&
					config.personalSignIns && { personal: { signIns: models.personalSignIns, fallback: config.personalSignIns.fallback } }),
				...(options.clock && { clock: options.clock }),
			}));
	} catch (error) {
		await runtime.close();
		ledger.close();
		throw error;
	}

	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			log("Request failed", error);
			if (!res.headersSent) res.writeHead(500).end("internal error");
		});
	});
	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const path = new URL(req.url ?? "/", "http://localhost").pathname;
		if (req.method === "GET" && path === HEALTH_PATH) {
			health(res);
			return;
		}
		// The setup page answers only while no GitHub App is set.
		if (path === SETUP_PATH || path.startsWith(`${SETUP_PATH}/`)) {
			res.writeHead(404).end("not found");
			return;
		}
		if (dashboard && path !== WEBHOOK_PATH) {
			await dashboard.handle(req, res);
			return;
		}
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
		try {
			await dispatcher.dispatch(result.event);
		} catch (error) {
			if (!(error instanceof ForgeAccessError)) throw error;
			// 503 asks the sender to deliver it again; a later delivery or event starts the work again.
			log(`${error.message}. Open Ship did not act on this delivery.`);
			res.writeHead(503).end("no access to GitHub");
			return;
		}
		res.writeHead(202).end("accepted");
	}

	// The platform health check: 200 when the SQLite storage answers a read, 503 when not. It needs no sign-in and logs
	// nothing, because the platform calls it often.
	function health(res: ServerResponse): void {
		const ok = storageAnswers(config.dataDir);
		res
			.writeHead(ok ? 200 : 503, { "content-type": "application/json", "cache-control": "no-store" })
			.end(JSON.stringify({ status: ok ? "ok" : "failing" }));
	}

	server.on("upgrade", (req, socket) => {
		if (dashboard) dashboard.upgrade(req, socket);
		else socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
	});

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
			await dashboard?.close();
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

function defaultLog(message: string, error?: unknown): void {
	if (error === undefined) console.error(message);
	else console.error(message, error);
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

/** The deeper of two Review levels. */
function deeper(a: ReviewLevel, b: ReviewLevel): ReviewLevel {
	return REVIEW_LEVELS.indexOf(a) >= REVIEW_LEVELS.indexOf(b) ? a : b;
}

/**
 * The ForgeAccessError in a report of the Durable runtime, if there is one. The report is the error itself, or a
 * report of pi-durable that carries the error of an extension in `error`.
 */
function forgeAccessErrorOf(report: unknown): ForgeAccessError | undefined {
	if (report instanceof ForgeAccessError) return report;
	const inner = typeof report === "object" && report !== null && "error" in report ? report.error : undefined;
	return inner instanceof ForgeAccessError ? inner : undefined;
}

import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Pi from "@alchemy.run/pi";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { stringify } from "yaml";
import { instanceConfigSource, loadInstanceConfig } from "../../src/instance-config/instance-config.ts";
import { createGitHubForge } from "../../src/forge/github.ts";
import { type CredentialCheck, checkCredentials, signIn } from "../../src/models/models.ts";
import { type CommandOutput, checkConfigCommand } from "../../src/operator-commands.ts";
import type { SubmittedReviewState } from "../../src/forge/forge.ts";
import {
	type PullRequestFinding,
	readPullRequestFindings,
	type ReviewRecords,
	readRecordedFindings,
	readReviewOfHead,
	readReviewRunResult,
	type RecordedFinding,
	type ReviewOfHead,
	type ReviewRunResult,
} from "../../src/review/result.ts";
import { type FakeCheck, FakeForge, type FakeMergeGroup, type FakePullRequest, type FakePush, type FakeReviewComment } from "./fake-forge.ts";
import { selfHostConfigSource } from "../../src/program/config-source.ts";
import { SELF_HOSTED } from "../../src/program/instance-id.ts";
import { InstanceRuntimes, ProgramOptions, reviewProgram } from "../../src/program/review-program.ts";
import type { InstanceSpend } from "../../src/program/instance-store.ts";
import type { PersonalSignIns } from "../../src/models/models.ts";
import { serveProgram } from "../../src/program/serve.ts";
import { importDataFolder, signInKeys } from "../../src/program/import-0-3.ts";
import { instanceDeviceId, personalSignInsCommand, type SignInCommand, subscriptionSignInsOf } from "../../src/program/sign-in-commands.ts";
import { InstanceAggregate, instanceAggregateId, RecordReview, RecordSpend } from "../../src/program/instance-aggregate.ts";
import { RecordMonthReview, SpendMonth, spendMonthId } from "../../src/program/spend-month.ts";
import type { ReviewRow, SpendRow } from "../../src/spend/spend-book.ts";
import { RunList } from "../../src/program/run-list.ts";
import type { SignInStore } from "../../src/models/sign-in-store.ts";
import { FakeGitHubRestApi } from "./fake-github-rest-api.ts";
import { InMemoryControlPlane, inMemoryHosts, KeptState, resumeSagas, resumeStewardSessions } from "./program-hosts.ts";
import { deliveryPending, resumeDeliveries } from "./delivery-hosts.ts";
import { TestClock } from "./test-clock.ts";
import type { SandboxDriver } from "../../src/sandbox/sandbox-parts.ts";
import { configuredSandboxBackends, driverSandboxBackends } from "../../src/program/sandboxes.ts";
import { candidateOf, findingsMessage, followUpMessage, ScriptedRole, ScriptedSubscription, scriptedInteraction, verdictMessage } from "./scripted-models.ts";
import { checkRunPayload, checkRunRerequestedPayload, checkSuiteRerequestedPayload, issueCommentPayload, labelPayload, mergeGroupPayload, pullRequestPayload, pullRequestReviewPayload, pushPayload, reviewCommentPayload, signPayload } from "./webhooks.ts";

export const APPROVALS_CHECK_NAME = "Open Ship Approvals";

export const WEBHOOK_SECRET = "test-webhook-secret";

/** A running Instance of the harness: its URL, its Spend, and how to stop it. */
interface Instance {
	readonly url: string;
	readonly spend: InstanceSpendView;
	/** Whether the Dispatcher did not finish with the delivery `deliveryId` yet. */
	dispatching(deliveryId: string): Promise<boolean>;
	close(): Promise<void>;
}

/** The Spend of the Instance as the Instance aggregate holds it, read in a test without a wait. */
export interface InstanceSpendView {
	run(name: string): ReturnType<ReturnType<InstanceSpend["latest"]>["run"]>;
	total(filter?: Parameters<ReturnType<InstanceSpend["latest"]>["total"]>[0]): ReturnType<ReturnType<InstanceSpend["latest"]>["total"]>;
	month(): string;
}

/**
 * Spend rows and Reviews to write into the aggregates of an Instance. `instance`: as release 0.4.0 left them in the
 * Instance aggregate, also from an import of 0.3 data. `months`: Reviews in the Spend month aggregate of each month.
 */
export interface SpendSeed {
	readonly instance?: { readonly spend?: readonly SpendRow[]; readonly reviews?: readonly ReviewRow[] };
	readonly months?: Readonly<Record<string, { readonly reviews: readonly ReviewRow[] }>>;
}

// biome-ignore lint: the config is free-form YAML that tests edit.
export type ConfigObject = Record<string, any>;

export interface TestInstanceOptions {
	/** Edit the Instance config before boot. The default connects `acme/app` and maps the lens role to a scripted model. */
	readonly config?: (config: ConfigObject) => void;
	/** Extra or replaced environment variables for boot. `undefined` removes one. */
	readonly env?: Record<string, string | undefined>;
	/** Boot the Instance at once (default). Set false to run `login` first, as an Operator does before `serve`. */
	readonly boot?: boolean;
	/** The fake Forge to use, such as the one of an earlier Instance. The default is a new one. */
	readonly forge?: FakeForge;
	/** A folder that `backupData` made. Its content becomes the data folder before boot, as a restored volume would. */
	readonly restoreData?: string;
	/** Runs before the first boot, for example to script a model reply that a resumed Run needs. */
	readonly prepare?: (instance: TestInstance) => void;
	/**
	 * Where the Instance config goes: a file at `configPath` (default), or the `OPEN_SHIP_CONFIG_YAML` environment
	 * variable with no file. With `env`, `data_dir` becomes an absolute path in the temporary folder.
	 */
	readonly configIn?: "file" | "env";
	/**
	 * Reach the fake Forge through a fake GitHub API over HTTP and the GitHub Forge module, as a real Instance does. The
	 * fake API answers only calls whose `Authorization` header `accepts` takes. It sets `github.base_url`.
	 */
	readonly githubApi?: { accepts(authorization: string | undefined): boolean };
	/**
	 * The Sandbox platform (in-memory, or the fake E2B) that the Sandbox Layer of the Instance program uses, whatever
	 * backend the Instance config names. Each boot gets a new driver on it, as an Instance after a restart does.
	 */
	readonly sandboxes?: SandboxPlatform;
}

/** A Sandbox platform of the tests, such as the in-memory platform or the fake E2B: a new driver on it for each boot. */
export interface SandboxPlatform {
	driver(): SandboxDriver;
}

export interface SendOptions {
	readonly deliveryId?: string;
	/** Replace the computed `X-Hub-Signature-256` header. */
	readonly signature?: string;
}

export interface CommentOptions extends SendOptions {
	/** Login of the commenter; default `maintainer`. */
	readonly author?: string;
	readonly authorType?: "User" | "Bot";
}

let deliveries = 0;
let commentIds = 9000;
let sentinels = 0;

/**
 * The Instance test harness: the Instance program, booted in-process on the in-memory Domain and AI hosts, with the fake
 * Forge and scripted models on the pi-ai faux provider. Its state outlives a stop, as a data volume does. Tests send
 * webhooks and read the fake Forge.
 */
export class TestInstance {
	readonly forge: FakeForge;
	/** The fake GitHub API in front of the fake Forge, when the `githubApi` option is set. */
	readonly githubApi: FakeGitHubRestApi | undefined;
	/** Scripted models, one per Model role. The default config maps each role to its own. */
	readonly lens = new ScriptedRole("scripted-lens");
	readonly verifier = new ScriptedRole("scripted-verifier");
	/** Priced like a large model, so that Steward rounds have a Spend above zero. */
	readonly steward = new ScriptedRole("scripted-steward", { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
	readonly classifier = new ScriptedRole("scripted-classifier");
	/** A scripted model behind a Subscription sign-in, as provider `scripted-sub`. No role uses it by default. */
	readonly subscription = new ScriptedSubscription("scripted-sub");
	/** A second scripted Subscription sign-in, as provider `scripted-sub-b`. No role uses it by default. */
	readonly subscriptionB = new ScriptedSubscription("scripted-sub-b");
	/** Not mapped by the default config; a test maps the deep_verifier role to it. */
	readonly deepVerifier = new ScriptedRole("scripted-deep_verifier");
	/** The Instance clock. `clock.advance(ms)` moves it forward; it stays the same across restarts. */
	readonly clock = new TestClock();
	readonly folder: string;
	/** The data folder, from `data_dir` in the Instance config. */
	readonly dataDir: string;
	readonly configPath: string;
	readonly env: Record<string, string | undefined>;
	/** The time the Instance sees, for the month of the Spend ledger. `undefined`: the real time. */
	now: Date | undefined;
	/** Messages the Instance logged, oldest first. A message with an error is also printed. */
	readonly logs: string[] = [];
	#sandboxes: SandboxPlatform | undefined;
	/** The state of the Instance program that outlives a stop, as a data volume does. */
	readonly #kept = new KeptState(() => this.clock.now());
	/** The stand-in for the Rivet engine of the Instance program. */
	readonly #controlPlane = new InMemoryControlPlane();
	#instance: Instance | undefined;
	/** Reads what the Review Runs of the running Instance recorded. */
	#reviews: ReviewRecords | undefined;
	/** The names of the Runs that the Run list of the running Instance shows as running. */
	#runningRuns: (() => Promise<readonly string[]>) | undefined;
	/** The Personal sign-ins of the running Instance program; `undefined` when the config turns them off. */
	#programSignIns: PersonalSignIns | undefined;
	/** Runs `import-0.3` against the running Instance program. */
	#importData: ((folder: string, env: Record<string, string>) => Promise<CommandOutput>) | undefined;
	/** Runs `personal-sign-ins` against the running Instance program. */
	#signInCommand: ((command: SignInCommand) => Promise<CommandOutput>) | undefined;
	#login: ((provider: string, interaction: ReturnType<typeof scriptedInteraction>) => Promise<void>) | undefined;
	#instanceState: (() => Promise<unknown>) | undefined;
	#spendMonthState: ((month: string) => Promise<unknown>) | undefined;
	#seedSpend: ((seed: SpendSeed) => Promise<void>) | undefined;
	#subscriptionSignIns: ((secret: string) => SignInStore) | undefined;

	private constructor(
		folder: string,
		configPath: string,
		env: Record<string, string | undefined>,
		forge: FakeForge,
		dataDir: string,
		githubApi: FakeGitHubRestApi | undefined,
	) {
		this.forge = forge;
		this.githubApi = githubApi;
		// Reviews get their time from the Instance clock, so `max_age` follows `clock.advance`.
		forge.now = () => this.clock.now();
		this.folder = folder;
		this.dataDir = dataDir;
		this.configPath = configPath;
		this.env = env;
		// Defaults, so a test scripts only the replies it cares about: a Lens with nothing queued finds nothing, and a
		// verifier with nothing queued confirms the Candidate finding.
		this.lens.fallback(() => findingsMessage([]));
		for (const verifier of [this.verifier, this.deepVerifier]) {
			verifier.fallback((context) => {
				const candidate = candidateOf(context);
				return verdictMessage(candidate, "confirmed");
			});
			// A follow-up of an earlier Finding with nothing queued finds it still open.
			verifier.followUpFallback(() => followUpMessage("open"));
		}
	}

	static defaultConfig(): ConfigObject {
		return {
			data_dir: "./data",
			server: { host: "127.0.0.1", port: 0 },
			github: { app_id: 1, private_key_env: "GITHUB_APP_PRIVATE_KEY", webhook_secret_env: "GITHUB_WEBHOOK_SECRET" },
			credentials: { scripted: { type: "api_key", env: "SCRIPTED_API_KEY" } },
			model_roles: Object.fromEntries(
				["lens", "verifier", "steward", "classifier"].map((role) => [
					role,
					{ provider: `scripted-${role}`, model: "scripted", credential: "scripted" },
				]),
			),
			repos: ["acme/app"],
			sandbox: { backend: "local", allow_unsafe_local: true },
			// One Lens keeps model replies easy to script. Tests of the Review levels set their own.
			review: { level: "quick" },
		};
	}

	static async start(options: TestInstanceOptions = {}): Promise<TestInstance> {
		const folder = await mkdtemp(join(tmpdir(), "open-ship-test-"));
		const config = TestInstance.defaultConfig();
		options.config?.(config);
		const forge = options.forge ?? new FakeForge();
		let githubApi: FakeGitHubRestApi | undefined;
		if (options.githubApi) {
			const auth = options.githubApi;
			githubApi = new FakeGitHubRestApi(forge, (authorization) => auth.accepts(authorization));
			await githubApi.start();
			config.github = { ...config.github, base_url: githubApi.url };
		}
		const configPath = join(folder, "open-ship.yml");
		const inEnv = options.configIn === "env";
		if (inEnv) config.data_dir = resolve(folder, String(config.data_dir));
		else await writeFile(configPath, stringify(config));
		const env: Record<string, string | undefined> = {
			GITHUB_APP_PRIVATE_KEY: "unused-in-tests",
			GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
			SCRIPTED_API_KEY: "scripted-key",
			...(inEnv && { OPEN_SHIP_CONFIG_YAML: stringify(config) }),
			...options.env,
		};
		const dataDir = resolve(folder, String(config.data_dir));
		const harness = new TestInstance(folder, configPath, env, forge, dataDir, githubApi);
		harness.#sandboxes = options.sandboxes;
		try {
			if (options.restoreData) await cp(options.restoreData, harness.dataDir, { recursive: true });
			options.prepare?.(harness);
			if (options.boot !== false) await harness.boot();
		} catch (error) {
			await githubApi?.stop();
			await rm(folder, { recursive: true, force: true });
			throw error;
		}
		return harness;
	}

	/** Copy the data folder of the stopped Instance to a new temporary folder, as an offline backup; return its path. */
	async backupData(): Promise<string> {
		if (this.#instance) throw new Error("Stop the Instance before a backup");
		const backup = await mkdtemp(join(tmpdir(), "open-ship-backup-"));
		await cp(this.dataDir, backup, { recursive: true });
		return backup;
	}

	get url(): string {
		if (!this.#instance) throw new Error("The Instance is stopped");
		return this.#instance.url;
	}

	/**
	 * `readSpend: false`: the harness does not read every month of Spend at boot, as a new node that has not served the
	 * dashboard yet. Then `spend` shows only what the node read or wrote since.
	 */
	async boot(options: { readonly readSpend?: boolean } = {}): Promise<void> {
		if (this.#instance) throw new Error("The Instance is already running");
		this.#instance = await this.#bootProgram(options.readSpend ?? true);
	}

	#forgeFor(config: { readonly github: Parameters<typeof createGitHubForge>[0]; readonly dataDir: string }) {
		if (!this.githubApi) return this.forge;
		return createGitHubForge(config.github, {
			gitDir: join(config.dataDir, "forge-git"),
			tempDir: join(config.dataDir, "tmp"),
			log: (message) => this.logs.push(message),
			now: () => this.clock.now(),
		});
	}

	#log(message: string, error?: unknown): void {
		this.logs.push(message);
		if (error !== undefined) console.error(message, error);
	}

	/**
	 * The Sandbox Layer options of the Instance program: the Sandbox platform, when the test gives one. Otherwise the
	 * backend of the Instance config, with the Instance clock for the waits after a 429.
	 */
	#sandboxProgramOptions() {
		const platform = this.#sandboxes;
		return { sandboxes: platform ? driverSandboxBackends(() => platform.driver()) : configuredSandboxBackends(this.clock) };
	}

	/**
	 * Boot the Instance program on the in-memory hosts, with the Review on it, the fake Forge and the scripted models. Its
	 * Effect clock is the Instance clock (see `effectClockOf`).
	 */
	async #bootProgram(readSpend: boolean): Promise<Instance> {
		const options = Layer.succeed(ProgramOptions, {
			forge: (_instance, config) => this.#forgeFor(config),
			extraProviders: this.#extraProviders(),
			now: () => this.clock.now(),
			spendNow: () => this.now ?? new Date(),
			signIn: () => this.forge,
			clock: this.clock,
			log: (message, error) => this.#log(message, error),
		});
		const kept = this.#kept;
		const server = await serveProgram({
			program: reviewProgram(kept.piStorage, { ...this.#sandboxProgramOptions(), stops: kept.sagas.boot() }).pipe(
				Layer.provideMerge(
					Layer.mergeAll(
						selfHostConfigSource({ configPath: this.configPath, env: this.env, log: (message) => this.logs.push(message) }),
						this.#controlPlane.layer,
						options,
						inMemoryHosts({ instances: new Set([SELF_HOSTED]), kept, clock: this.clock }),
					),
				),
			),
			host: "127.0.0.1",
			port: 0,
		});
		kept.sagas.resumeLate(() => void server.run(resumeSagas(kept)));
		if (kept.booted) {
			await server.run(resumeSagas(kept));
			await server.run(resumeStewardSessions(kept.domain.control.commits.filter((c) => c.aggregate === "StewardSession").map((c) => c.id)));
			await server.run(resumeDeliveries(kept.domain));
		}
		kept.booted = true;
		const unfollow = this.clock.follow(() => void server.run(kept.domain.control.drain));
		// An Instance in setup has no runtime, and no Spend.
		const runtime = await server
			.run(
				Effect.gen(function* () {
					return yield* (yield* InstanceRuntimes).of(SELF_HOSTED);
				}).pipe(Effect.orDie),
			)
			.catch(() => undefined);
		this.#programSignIns = runtime?.models.personalSignIns;
		this.#reviews = runtime?.reviews;
		this.#runningRuns = async () => {
			const list = await server.run(
				Effect.gen(function* () {
					return Option.getOrUndefined(yield* (yield* RunList).get(SELF_HOSTED));
				}).pipe(Effect.orDie),
			);
			return Object.entries(list?.runs ?? {}).flatMap(([name, row]) => (row.status === "running" ? [name] : []));
		};
		const spend: InstanceSpend | undefined = runtime?.spend;
		// The Spend as the Instance aggregate holds it now, also after a restart.
		if (readSpend) await spend?.read({ all: true });
		const extraProviders = this.#extraProviders();
		this.#login = async (provider, interaction) => {
			const config = await loadInstanceConfig(this.configPath, this.env);
			await server.run(
				Effect.gen(function* () {
					const store = yield* subscriptionSignInsOf(SELF_HOSTED);
					const deviceId = yield* instanceDeviceId(SELF_HOSTED);
					yield* Effect.tryPromise({
						try: () => signIn(config, provider, interaction, { extraProviders, subscriptionSignIns: store, deviceId: async () => deviceId }),
						catch: (error) => error,
					}).pipe(Effect.orDie);
				}),
			);
		};
		this.#subscriptionSignIns = await server.run(subscriptionSignInsOf(SELF_HOSTED));
		this.#instanceState = () =>
			server.run(
				Effect.gen(function* () {
					return yield* (yield* InstanceAggregate).get(instanceAggregateId(SELF_HOSTED));
				}),
			);
		this.#spendMonthState = (month) =>
			server.run(
				Effect.gen(function* () {
					return yield* (yield* SpendMonth).get(spendMonthId(SELF_HOSTED, month));
				}),
			);
		this.#seedSpend = async (seed) => {
			await server.run(
				Effect.gen(function* () {
					const instances = yield* InstanceAggregate;
					const months = yield* SpendMonth;
					const instance = instanceAggregateId(SELF_HOSTED);
					for (const row of seed.instance?.spend ?? []) yield* instances.send(new RecordSpend({ instance, row }));
					for (const review of seed.instance?.reviews ?? []) yield* instances.send(new RecordReview({ instance, review }));
					for (const [month, { reviews }] of Object.entries(seed.months ?? {})) {
						for (const review of reviews) yield* months.send(new RecordMonthReview({ spendMonth: spendMonthId(SELF_HOSTED, month), review: { ...review, month } }));
					}
				}),
			);
			await spend?.read({ all: true });
		};
		this.#signInCommand = async (command) => {
			const config = await loadInstanceConfig(this.configPath, this.env);
			return server.run(personalSignInsCommand({ instance: SELF_HOSTED, config, command }));
		};
		this.#importData = async (folder, env) => {
			const config = await loadInstanceConfig(this.configPath, this.env);
			const keys = signInKeys({ ...this.env, ...env }, { env: config.signIns.keyEnv, value: config.signIns.key });
			const output = await server.run(importDataFolder({ folder, instance: SELF_HOSTED, keys, now: () => this.now ?? new Date() }));
			await spend?.read({ all: true });
			return output;
		};
		return {
			url: server.url,
			dispatching: (deliveryId) => server.run(deliveryPending(kept.domain, deliveryId)),
			async close() {
				unfollow();
				await server.close();
			},
			get spend(): InstanceSpendView {
				if (!spend) throw new Error("The Instance waits for setup and has no Spend");
				// The Instance aggregate as this process last read or wrote it: in a test, every write goes through it.
				return { run: (name) => spend.latest().run(name), total: (filter) => spend.latest().total(filter), month: () => spend.latest().month() };
			},
		};
	}

	/** Take away the state of the running Instance: the Rivet engine of the Instance program stops answering. */
	async breakStorage(): Promise<void> {
		this.#controlPlane.down();
	}

	/** The Spend of the running Instance. */
	get spend(): InstanceSpendView {
		if (!this.#instance) throw new Error("The Instance is stopped");
		return this.#instance.spend;
	}

	#extraProviders() {
		return [this.lens, this.verifier, this.steward, this.classifier, this.deepVerifier, this.subscription, this.subscriptionB].map(
			(r) => r.piProvider,
		);
	}

	/**
	 * `login` connects a Personal sign-in of `provider`, pasting `code` (default: the login). The harness runs the connect
	 * flow of "My AI subscription" in the Models module directly, so a test needs no dashboard in its Instance config.
	 */
	async connectPersonalSignIn(login: string, provider: string, code = login): Promise<void> {
		if (!this.#programSignIns) throw new Error("The Instance config turns Personal sign-ins off");
		await this.#programSignIns.connect(login, provider, scriptedInteraction(code), () => this.clock.now());
	}

	/** Disconnect the Personal sign-in of `login`, as "My AI subscription" or `personal-sign-ins remove` does. */
	async disconnectPersonalSignIn(login: string): Promise<boolean> {
		if (!this.#programSignIns) throw new Error("The Instance config turns Personal sign-ins off");
		return this.#programSignIns.disconnect(login);
	}

	/**
	 * Run `login <provider>` against the Instance aggregate of this Instance, pasting `code` at the prompt, as the command
	 * does on an Instance stack. A stopped Instance boots for the login and stops again after it.
	 */
	async login(provider: string, code = "code-1"): Promise<{ urls: string[] }> {
		const stopped = this.#instance === undefined;
		if (stopped) await this.boot();
		try {
			const interaction = scriptedInteraction(code);
			await this.#login!(provider, interaction);
			return { urls: interaction.urls };
		} finally {
			if (stopped) await this.stop();
		}
	}

	/** The state of the Instance aggregate of the running Instance, as the aggregate keeps it. */
	async instanceState(): Promise<unknown> {
		if (!this.#instanceState) throw new Error("The Instance is stopped");
		return this.#instanceState();
	}

	/** The state of the Spend month aggregate of `month` (`YYYY-MM`) of the running Instance, as the aggregate keeps it. */
	async spendMonthState(month: string): Promise<unknown> {
		if (!this.#spendMonthState) throw new Error("The Instance is stopped");
		return this.#spendMonthState(month);
	}

	/** Write Spend rows and Reviews into the aggregates of the running Instance, such as the rows that release 0.4.0 left. */
	async seedSpend(seed: SpendSeed): Promise<void> {
		if (!this.#seedSpend) throw new Error("The Instance is stopped");
		await this.#seedSpend(seed);
	}

	/** The name of the Review Run of the head commit of `pr`, as its "Open Ship Review" Check on the Forge carries it. */
	reviewRunName(pr: FakePullRequest): string {
		const check = this.forge.checks(pr.repo).find((c) => c.name === "Open Ship Review" && c.headSha === pr.headSha);
		if (!check?.externalId) throw new Error(`No Open Ship Review Check on ${pr.repo}#${pr.number} at ${pr.headSha}`);
		return check.externalId;
	}

	/** The Review of the head commit of `pr`, as the Review result module reads it from the Forge and the Review Runs. */
	async reviewOfHead(pr: FakePullRequest): Promise<ReviewOfHead> {
		return readReviewOfHead(this.forge, this.#records(), refOf(pr), pr.headSha);
	}

	/** The Findings of `pr`, as the Review result module reads them from the Forge. */
	async findingsOf(pr: FakePullRequest): Promise<PullRequestFinding[]> {
		return readPullRequestFindings(this.forge, refOf(pr), pr.headSha);
	}

	/** The recorded Findings of the head commit of `pr`, as the Review result module reads them from the Review Runs. */
	async recordedFindingsOf(pr: FakePullRequest): Promise<RecordedFinding[]> {
		return readRecordedFindings(this.#records(), refOf(pr), pr.headSha);
	}

	/** The recorded result of the Review Run `runName`, as the Review result module reads it from the Review Runs. */
	async reviewRunResult(runName: string): Promise<ReviewRunResult> {
		return readReviewRunResult(this.#records(), runName);
	}

	#records(): ReviewRecords {
		if (!this.#reviews) throw new Error("The Instance is stopped or waits for setup");
		return this.#reviews;
	}

	/** Run `check-config`: one small test call per Credential. */
	async checkConfig(): Promise<readonly CredentialCheck[]> {
		const config = await loadInstanceConfig(this.configPath, this.env);
		return this.#onAggregate((subscriptionSignIns) =>
			checkCredentials(config, { extraProviders: this.#extraProviders(), source: this.configPath, ...(subscriptionSignIns && { subscriptionSignIns }) }),
		);
	}

	/** Run `check-config` against this Instance's config, and return what it prints. */
	async checkConfigOutput(options: { skipSandbox?: boolean } = {}): Promise<CommandOutput> {
		const config = await loadInstanceConfig(this.configPath, this.env);
		return this.#onAggregate((subscriptionSignIns) =>
			checkConfigCommand(config, instanceConfigSource(this.configPath, this.env), {
				extraProviders: this.#extraProviders(),
				...(subscriptionSignIns && { subscriptionSignIns }),
				...options,
			}),
		);
	}

	/**
	 * Run `work` with the Subscription sign-ins of the Instance aggregate, as `check-config` on an Instance stack reads
	 * them. A stopped Instance boots for it and stops after it. An Instance config that does not boot gives no store:
	 * `check-config` then reports the errors of the config itself.
	 */
	async #onAggregate<A>(work: (subscriptionSignIns: ((secret: string) => SignInStore) | undefined) => Promise<A>): Promise<A> {
		const stopped = this.#instance === undefined;
		if (stopped) {
			try {
				await this.boot();
			} catch {
				return work(undefined);
			}
		}
		try {
			return await work(this.#subscriptionSignIns);
		} finally {
			if (stopped) await this.stop();
		}
	}

	/**
	 * Run `import-0.3 <folder>` against the running Instance program, and return what it prints. `env` adds variables to
	 * the environment of the command, such as the sign-in key of the 0.3 Instance.
	 */
	async importData(folder: string, env: Record<string, string> = {}): Promise<CommandOutput> {
		if (!this.#importData) throw new Error("import-0.3 imports into a running Instance program");
		return this.#importData(folder, env);
	}

	/** Run `personal-sign-ins list` against the Instance aggregate of the running Instance, and return what it prints. */
	async personalSignIns(): Promise<CommandOutput> {
		return this.#programSignInCommand({ action: "list" });
	}

	/** Run `personal-sign-ins remove <login>` against this Instance, as `personalSignIns` does, and return what it prints. */
	async removePersonalSignIn(login: string): Promise<CommandOutput> {
		return this.#programSignInCommand({ action: "remove", login });
	}

	#programSignInCommand(command: SignInCommand): Promise<CommandOutput> {
		if (!this.#signInCommand) throw new Error("personal-sign-ins runs against a running Instance program");
		return this.#signInCommand(command);
	}

	/** Stop the Instance as a crash or a deploy would, keeping its storage. */
	async stop(): Promise<void> {
		const instance = this.#instance;
		this.#instance = undefined;
		this.#reviews = undefined;
		this.#runningRuns = undefined;
		this.#programSignIns = undefined;
		this.#importData = undefined;
		this.#signInCommand = undefined;
		this.#login = undefined;
		this.#instanceState = undefined;
		this.#spendMonthState = undefined;
		this.#seedSpend = undefined;
		this.#subscriptionSignIns = undefined;
		// A saga activity in flight keeps no result, as at a crash; the next boot runs it again.
		if (instance) this.#kept.sagas.stop();
		await instance?.close();
	}

	/** Stop the Instance and boot it again on the same storage. */
	async restart(options: { readonly readSpend?: boolean } = {}): Promise<void> {
		await this.stop();
		await this.boot(options);
	}

	async close(): Promise<void> {
		await this.stop();
		await this.githubApi?.stop();
		await this.forge.dispose();
		await rm(this.folder, { recursive: true, force: true });
		await rm(this.dataDir, { recursive: true, force: true });
	}

	/** POST a webhook delivery to the Instance, signed with the webhook secret. */
	async sendWebhook(event: string, payload: unknown, options: SendOptions = {}): Promise<{ status: number }> {
		const body = JSON.stringify(payload);
		const deliveryId = options.deliveryId ?? `delivery-${++deliveries}-${Date.now()}`;
		const signature = options.signature ?? (await signPayload(WEBHOOK_SECRET, body));
		const response = await fetch(new URL("/webhooks/github", this.url), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": event,
				"x-github-delivery": deliveryId,
				"x-hub-signature-256": signature,
			},
			body,
		});
		await response.arrayBuffer();
		if (response.status === 202) await this.#dispatched(deliveryId);
		return { status: response.status };
	}

	/**
	 * Wait until the Dispatcher finished with a delivery that the Instance accepted, as a test reads the Forge after a
	 * delivery. A stop of the Instance ends the wait: the next boot dispatches the delivery.
	 */
	async #dispatched(deliveryId: string): Promise<void> {
		const instance = this.#instance;
		while (instance !== undefined && this.#instance === instance) {
			const pending = await instance.dispatching(deliveryId).catch(() => false);
			if (!pending) return;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	}

	/** Send a `pull_request` webhook for a pull request held by the fake Forge. */
	async sendPullRequest(action: string, pr: FakePullRequest, options: SendOptions = {}): Promise<{ status: number }> {
		return this.sendWebhook("pull_request", pullRequestPayload(action, pr), options);
	}

	/** Send an `issue_comment` webhook for a new top-level comment on a pull request. */
	async sendComment(pr: FakePullRequest, body: string, options: CommentOptions = {}): Promise<{ status: number; commentId: number }> {
		const commenter = { login: options.author ?? "maintainer", type: options.authorType ?? ("User" as const) };
		const commentId = ++commentIds;
		const sent = await this.sendWebhook("issue_comment", issueCommentPayload(pr, body, commenter, commentId), options);
		return { ...sent, commentId };
	}

	/** Send an `issue_comment` webhook: a person edited their top-level comment from `previousBody` to `body`. */
	async sendCommentEdit(pr: FakePullRequest, commentId: number, previousBody: string, body: string, options: CommentOptions = {}): Promise<{ status: number }> {
		const commenter = { login: options.author ?? "maintainer", type: options.authorType ?? ("User" as const) };
		return this.sendWebhook("issue_comment", issueCommentPayload(pr, body, commenter, commentId, "edited", previousBody), options);
	}

	/** Send an `issue_comment` webhook: a person deleted their top-level comment. */
	async sendCommentDelete(pr: FakePullRequest, commentId: number, body: string, options: CommentOptions = {}): Promise<{ status: number }> {
		const commenter = { login: options.author ?? "maintainer", type: options.authorType ?? ("User" as const) };
		return this.sendWebhook("issue_comment", issueCommentPayload(pr, body, commenter, commentId, "deleted"), options);
	}

	/** Send a `check_run` webhook for a check on the head commit of a pull request (default action `completed`). */
	async sendCheckRun(
		pr: FakePullRequest,
		check: { readonly name: string; readonly conclusion: string; readonly action?: string },
		options: SendOptions = {},
	): Promise<{ status: number }> {
		return this.sendWebhook("check_run", checkRunPayload(pr, check), options);
	}

	/**
	 * A person clicks the re-run button on a check that the Instance wrote on the pull request: send the
	 * `check_run.rerequested` webhook. The sender defaults to `maintainer`.
	 */
	async sendCheckRerun(pr: FakePullRequest, check: FakeCheck, options: CommentOptions = {}): Promise<{ status: number }> {
		const sender = { login: options.author ?? "maintainer", type: options.authorType ?? ("User" as const) };
		return this.sendWebhook("check_run", checkRunRerequestedPayload(pr, check, sender), options);
	}

	/**
	 * A person clicks "Re-run all checks" on the check suite of the Instance's GitHub App on a commit of the pull request
	 * (default: its head commit): send the `check_suite.rerequested` webhook. The sender defaults to `maintainer`.
	 */
	async sendCheckSuiteRerun(pr: FakePullRequest, options: CommentOptions & { readonly headSha?: string } = {}): Promise<{ status: number }> {
		const sender = { login: options.author ?? "maintainer", type: options.authorType ?? ("User" as const) };
		const headSha = options.headSha ?? pr.headSha;
		const suite = { id: this.forge.checkSuiteId(pr.repo, headSha), headSha };
		return this.sendWebhook("check_suite", checkSuiteRerequestedPayload(pr, suite, sender), options);
	}

	/** Send a `pull_request` webhook that adds or removes a label; the sender defaults to `maintainer`. */
	async sendLabel(
		action: "labeled" | "unlabeled",
		pr: FakePullRequest,
		label: string,
		options: CommentOptions = {},
	): Promise<{ status: number }> {
		const sender = { login: options.author ?? "maintainer", type: options.authorType ?? ("User" as const) };
		return this.sendWebhook("pull_request", labelPayload(action, pr, label, sender), options);
	}

	/** Send a `pull_request_review_comment` webhook for a review comment that `forge.addReviewComment` made. */
	async sendReviewComment(pr: FakePullRequest, comment: FakeReviewComment, options: SendOptions = {}): Promise<{ status: number }> {
		return this.sendWebhook("pull_request_review_comment", reviewCommentPayload(pr, comment), options);
	}

	/** Send a `merge_group` webhook (default action `checks_requested`) for a merge group that `forge.addMergeGroup` made. */
	async sendMergeGroup(group: FakeMergeGroup, options: SendOptions & { readonly action?: string } = {}): Promise<{ status: number }> {
		return this.sendWebhook("merge_group", mergeGroupPayload(group, options.action), options);
	}

	/** Send a `push` webhook for a branch of a fake git repository, at the commit the branch points at now. */
	async sendPush(repo: string, branch: string, options: SendOptions = {}): Promise<{ status: number }> {
		const after = await this.forge.branchHead(repo, branch);
		return this.sendWebhook("push", pushPayload(repo, branch, "0".repeat(40), after), options);
	}

	/** Send the `push` webhook of a push that `forge.pushFiles` made, with its commit and the paths it changes. */
	async sendFilePush(push: FakePush, options: SendOptions = {}): Promise<{ status: number }> {
		const commit = { id: push.after, added: push.added, modified: push.modified, removed: push.removed };
		return this.sendWebhook("push", pushPayload(push.repo, push.branch, push.before, push.after, [commit]), options);
	}

	/** A person (or bot) submits a review on the head commit: the fake Forge records it and the Instance gets the webhook. */
	async sendReview(
		pr: FakePullRequest,
		review: { author: string; state: SubmittedReviewState; authorType?: "User" | "Bot"; body?: string },
		options: SendOptions = {},
	): Promise<{ status: number }> {
		const added = this.forge.addSubmittedReview(pr, review);
		const authorType = review.authorType ?? "User";
		const state = review.state.toUpperCase();
		const payload = pullRequestReviewPayload("submitted", pr, {
			id: added.id,
			author: review.author,
			authorType,
			state,
			commitId: added.commitId,
			...(review.body !== undefined && { body: review.body }),
		});
		return this.sendWebhook("pull_request_review", payload, options);
	}

	/**
	 * Wait until the Open Ship Approvals check on the pull request's head commit has a title that matches `title`
	 * (any title when it is left out), and return the check. An evaluation writes the check last.
	 */
	async approvalsCheck(pr: FakePullRequest, title?: string | RegExp): Promise<FakeCheck> {
		// Two pull requests can share a head commit; the external ID names the pull request.
		const find = (f: FakeForge) =>
			f
				.checks(pr.repo)
				.find((c) => c.headSha === pr.headSha && c.name === APPROVALS_CHECK_NAME && c.externalId?.startsWith(`${pr.repo}#${pr.number}/`) !== false);
		const matches = (c: FakeCheck | undefined) => {
			const t = c?.output?.title;
			if (t === undefined) return false;
			if (title === undefined) return true;
			return typeof title === "string" ? t === title : title.test(t);
		};
		try {
			await this.forge.waitFor((f) => matches(find(f)));
		} catch (error) {
			throw new Error(`No Approvals check titled ${String(title)}; the check is ${JSON.stringify(find(this.forge)?.output?.title)}`, {
				cause: error,
			});
		}
		return find(this.forge)!;
	}

	/**
	 * Wait until the Open Ship Approvals check on the head commit of a merge group (the Merge queue stamp) has a title
	 * that matches `title` (any title when it is left out), and return the check.
	 */
	async mergeQueueStamp(group: FakeMergeGroup, title?: string | RegExp): Promise<FakeCheck> {
		const find = (f: FakeForge) => f.checks(group.repo).find((c) => c.headSha === group.headSha && c.name === APPROVALS_CHECK_NAME);
		const matches = (c: FakeCheck | undefined) => {
			const t = c?.output?.title;
			if (t === undefined) return false;
			if (title === undefined) return true;
			return typeof title === "string" ? t === title : title.test(t);
		};
		try {
			await this.forge.waitFor((f) => matches(find(f)));
		} catch (error) {
			throw new Error(`No Merge queue stamp titled ${String(title)}; the stamp is ${JSON.stringify(find(this.forge)?.output?.title)}`, {
				cause: error,
			});
		}
		return find(this.forge)!;
	}

	/**
	 * Wait until every delivery sent before this call has been handled, and every Run that ran before this call has
	 * ended or waits for its next event. A maintainer requests a Review on a new pull request in `repo`, and the call
	 * waits until that Review has completed. The Review uses the Lens and verifier fallback replies when nothing is
	 * queued. The sagas of the Runs run side by side, so the sentinel Review can end before an earlier Run: the call
	 * then also waits until the Run list shows none of the earlier Runs as running.
	 */
	async settle(repo = "acme/app", timeoutMs = 10_000): Promise<void> {
		const before = (await this.#runningRuns?.()) ?? [];
		const pr = this.forge.addPullRequest({ repo, number: 9000 + ++sentinels });
		this.forge.setPermission(repo, "sentinel-maintainer", "write");
		await this.sendComment(pr, "@open-ship review", { author: "sentinel-maintainer" });
		await this.reviewCompleted(pr);
		// A Run that a delivery before this call started can show in the Run list only after the first read.
		const sentinel = `${repo}#${pr.number}/`;
		const earlier = new Set([...before, ...((await this.#runningRuns?.()) ?? [])].filter((name) => !name.startsWith(sentinel)));
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const running = new Set((await this.#runningRuns?.()) ?? []);
			const left = [...earlier].filter((name) => running.has(name));
			if (left.length === 0) return;
			if (Date.now() > deadline) throw new Error(`settle timed out: these Runs still run: ${left.join(", ")}`);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	/**
	 * Wait until the Open Ship Review check of this pull request on its head commit has completed. Two pull requests can
	 * share a head commit, so the check must be the one of this pull request (its external ID names the number).
	 */
	async reviewCompleted(pr: FakePullRequest): Promise<void> {
		const ownCheck = `${pr.repo}#${pr.number}/review/${pr.headSha}`;
		await this.forge.waitFor((f) =>
			f
				.checks(pr.repo)
				.some((c) => c.headSha === pr.headSha && c.name === "Open Ship Review" && c.status === "completed" && c.externalId?.startsWith(ownCheck)),
		);
	}
}

/** The Forge reference of a pull request of the fake Forge. */
function refOf(pr: FakePullRequest): { repo: { owner: string; name: string }; number: number } {
	const [owner, name] = pr.repo.split("/") as [string, string];
	return { repo: { owner, name }, number: pr.number };
}




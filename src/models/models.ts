// The Models module wraps pi-ai. It turns the Credentials, custom providers and Model roles of the Instance config
// into one model collection, and it resolves a Model role to the model that does that job. It also runs the
// Subscription sign-in (`login`), the connect flow of Personal sign-ins and the Credential test calls of
// `check-config`.
//
// A model call finds its credential by the provider ID of its model. A Run that a Personal sign-in pays for therefore
// calls a copy of the provider under the ID `<provider>~<login>`, and that ID leads to the Member's own store.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type AuthInteraction,
	calculateCost,
	type Credential as PiCredential,
	type CredentialInfo,
	type CredentialStore,
	createProvider,
	InMemoryCredentialStore,
	type Api,
	type Model,
	type Models,
	type MutableModels,
	type Provider,
	type ProviderStreams,
	type Usage,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

// Only this module imports pi-ai. The login prompts of the CLI use these types.
export type { AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";
import {
	type CustomProvider,
	type InstanceConfig,
	type Credential,
	InstanceConfigError,
	instanceNeverPays,
	type ModelRoleName,
	personalSignInsFolder,
	type ProviderApi,
	type ThinkingLevel,
} from "../instance-config/instance-config.ts";
import { PersonalSignInFiles, type PersonalSignInInfo, type PersonalSignInStore } from "./personal-sign-ins.ts";
import { SignInStore, SignInStoreError } from "./sign-in-store.ts";
import { withoutSecrets } from "../shared/errors.ts";

export type { PersonalSignInInfo, PersonalSignInState } from "./personal-sign-ins.ts";

/**
 * Who pays for the model calls of a Run: the Instance Credential of each Model role, one Member's Personal sign-in, or
 * nothing. `none` comes from `personal_sign_ins.fallback: none` or `payer`, and such a Run makes no model call. It has
 * `payer` (a GitHub login; none when no Member causes the Run) when the Payer has no working Personal sign-in, and also
 * `role` and `provider` when the Payer's Personal sign-in works but the Model role `role` has no model for its
 * provider. `fallbackPayer` marks that the fallback `payer` applies: `login` or `payer` is then the Fallback Payer.
 */
export type PaidBy =
	| { readonly type: "instance" }
	| { readonly type: "personal"; readonly login: string; readonly provider: string; readonly fallbackPayer?: true }
	| {
			readonly type: "none";
			readonly payer?: string;
			readonly role?: ModelRoleName;
			readonly provider?: string;
			readonly fallbackPayer?: true;
	  };

export const INSTANCE_PAYS: PaidBy = { type: "instance" };

/** The longest model error text that a Check or a comment shows. */
const MODEL_ERROR_CHARS = 500;

/**
 * A model error as a Check or a comment shows it: its class, then the provider message with anything that looks like
 * a key or a token removed. The provider message can echo a Credential, and the text goes to the pull request.
 */
export function modelErrorText(message: string): string {
	const text = withoutSecrets(message.trim()).slice(0, MODEL_ERROR_CHARS);
	return `${modelErrorClass(message)}: ${text}`;
}

/**
 * True for a model error text that says HTTP 402 (payment required): the model payment limit is reached. It finds 402 at
 * the start, after a bracket or a colon, or after a word such as "status", "code", "HTTP" or "Error".
 */
export function isPaymentRequired(message: string): boolean {
	return /(?:^|[(\[:]|\b(?:status(?:[ _]code)?|code|http|error)\b["']?[\s:=]*)\s*402(?![a-z0-9])|payment[ _-]?required/i.test(message.trim());
}

/** A failed model response as pi-ai gives it. Some providers put the HTTP status in a diagnostic, as `details.status`. */
export interface FailedModelResponse {
	readonly errorMessage?: string;
	readonly diagnostics?: readonly { readonly details?: { readonly [key: string]: unknown } }[];
}

/**
 * True for a model response that a provider refused with HTTP 402. The HTTP status decides when the response carries
 * it; the error text decides when it does not.
 */
export function isPaymentRefusal(response: FailedModelResponse): boolean {
	const statuses = (response.diagnostics ?? []).map((d) => d.details?.status).filter((s) => typeof s === "number");
	if (statuses.includes(402)) return true;
	return isPaymentRequired(response.errorMessage ?? "");
}

/**
 * The error text that marks a model response as a 402 refusal. pi-durable tries a model call again when its error text
 * looks transient, such as "Provider returned error". It never tries again when the text says "billing", so the mark
 * stops the retry. The mark also starts with 402, so `isPaymentRequired` finds it in the failure of the Run.
 */
export function paymentRefusalText(errorMessage: string | undefined): string {
	return `402 Payment Required (billing): ${errorMessage ?? "no message"}`;
}

function modelErrorClass(message: string): string {
	if (/\b(401|403)\b|authenticat|unauthori[sz]ed|permission|invalid[ _-]?(x-)?api[ _-]?key/i.test(message)) return "Authentication error";
	if (/\b429\b|rate[ _-]?limit|usage limit|quota/i.test(message)) return "Rate limit error";
	if (/\b(500|502|503|504|529)\b|overloaded/i.test(message)) return "Provider error";
	if (/\b(400|404|422)\b|invalid_request|not[ _]found/i.test(message)) return "Request error";
	return "Model error";
}

/** The payer line of the Check details and the Run page: who paid for the model calls of a Run. */
export function payerLine(paidBy: PaidBy): string {
	if (paidBy.type === "none" && paidBy.fallbackPayer) {
		return paidBy.role === undefined
			? `Not paid: the Fallback Payer @${paidBy.payer} has no working Personal sign-in`
			: `Not paid: the Personal sign-in of the Fallback Payer @${paidBy.payer} has no model for the ${paidBy.role} role`;
	}
	if (paidBy.type === "none") {
		return paidBy.role === undefined
			? "Not paid: no working Personal sign-in"
			: `Not paid: the Personal sign-in of @${paidBy.payer} has no model for the ${paidBy.role} role`;
	}
	if (paidBy.type !== "personal") return "Instance Credential";
	const fallbackPayer = paidBy.fallbackPayer ? ", Fallback Payer" : "";
	return `Paid by @${paidBy.login} (${paidBy.provider} subscription${fallbackPayer})`;
}

/** The model a Model role resolves to. */
export interface RoleModel {
	readonly provider: string;
	readonly modelId: string;
	readonly thinking: ThinkingLevel | undefined;
	/** The role's Credential is a Subscription sign-in: its calls have tokens and no cost estimate. */
	readonly subscription: boolean;
	/** What pays for the calls: the Personal sign-in only when the role maps a model to its provider. */
	readonly paidBy: PaidBy;
}

/** The Personal sign-ins of the Members, and the flow that connects one. */
export interface PersonalSignIns {
	/** The providers that a Member can connect: those that the `personal` maps of the Model roles name. */
	readonly providers: readonly { readonly id: string; readonly name: string }[];
	/** The Personal sign-in of a Member, without its Credential; `undefined` when the Member has none. */
	read(login: string): Promise<PersonalSignInInfo | undefined>;
	/**
	 * Run the sign-in flow of `provider` for a Member, and store the result in place of the Member's earlier Personal
	 * sign-in. Open Ship picks the flow's method itself (a device code, or a code to paste), so `interaction` gets only
	 * what the Member must see or type. `now` gives the time of connection.
	 */
	connect(login: string, provider: string, interaction: AuthInteraction, now: () => number): Promise<void>;
	/** Delete the Member's Personal sign-in, so the next Run uses the fallback. False: the Member has none. */
	disconnect(login: string): Promise<boolean>;
}

export interface InstanceModels {
	/** The pi-ai model collection that every model call goes through. */
	readonly collection: Models;
	/**
	 * The model of a Model role for a Run that `paidBy` pays for (default: the Instance Credential). A Personal
	 * sign-in gets the model that the role's `personal` map names for its provider; a role with no model for that
	 * provider uses its Instance Credential with `fallback: instance`. Throws for a role the Instance config does not
	 * map, and for a role with no model for the provider with `fallback: none` or `payer`: the Instance never pays then.
	 */
	role(name: ModelRoleName, paidBy?: PaidBy): RoleModel;
	/**
	 * What pays for a Run that `payer` (a GitHub login) causes and that calls the Model roles `roles`: the Payer's
	 * Personal sign-in when it works, else the fallback: the Instance Credential, nothing with `fallback: none`, or the
	 * Personal sign-in of the Fallback Payer with `fallback: payer` (nothing when that sign-in does not work either).
	 * With `fallback: none` or `payer`, a Personal sign-in pays only when each of `roles` has a model for its provider.
	 * `undefined`: no Member causes the Run. A Run asks this once, when it starts, and keeps the answer.
	 */
	paidBy(payer: string | undefined, roles: readonly ModelRoleName[]): Promise<PaidBy>;
	/**
	 * Whether a model call of a Run that `paidBy` pays for, in one of the Model roles `roles`, can go to the Instance
	 * Credential, so that the Spend limits apply to the Run: an Instance-paid Run, or a Run on a Personal sign-in with a
	 * role that has no model for its provider (`fallback: instance` only).
	 */
	instanceMayPay(paidBy: PaidBy, roles: readonly ModelRoleName[]): boolean;
	/** `undefined` when the Instance config does not turn Personal sign-ins on. */
	readonly personalSignIns: PersonalSignIns | undefined;
	/**
	 * The estimated cost in US dollars of a model's usage: the cost the provider reported, or else the tokens at the
	 * model's prices. Zero for a provider that the Instance reaches through a Subscription sign-in.
	 */
	estimateCost(provider: string, modelId: string, usage: Usage): number;
}

export interface CreateModelsOptions {
	/** Providers to add to the built-in ones. Tests pass pi-ai faux providers here. */
	readonly extraProviders?: readonly Provider[];
	/** Where a validation error says the config came from. */
	readonly source?: string;
	/**
	 * Where the Personal sign-ins are kept, given the sign-in key. Default: the files in the folder of the Instance
	 * config. The Instance program keeps them in the Instance aggregate.
	 */
	readonly personalSignIns?: (secret: string) => PersonalSignInStore;
	/**
	 * Where the Subscription sign-ins are kept, given the sign-in key. Default: the encrypted file of the data folder.
	 * The Instance program keeps them in the Instance aggregate, so that each node reads what `open-ship login` stored.
	 */
	readonly subscriptionSignIns?: (secret: string) => SignInStore;
	/**
	 * Check that each credential of type `subscription` has a stored sign-in, and fail with `InstanceConfigError` when one
	 * has none. Default: true. The Instance program sets it to false: a node of a pool cannot read the Instance aggregate
	 * before the node itself starts. A Model role without its sign-in then fails at its model call, and `check-config`
	 * names it.
	 */
	readonly checkSubscriptionSignIns?: boolean;
	/**
	 * The stable ID of the Instance that some sign-in flows (OpenAI) send. Default: the `device-id` file of the data
	 * folder. The Instance program keeps it in the Instance aggregate.
	 */
	readonly deviceId?: () => Promise<string>;
	/**
	 * Register the provider of each stored Personal sign-in at the start, for the Runs that a restart resumes. Default:
	 * true. The Instance program sets it to false: it asks for each model through `role`, which registers the provider,
	 * and a node of a pool cannot read the Instance aggregate before the node itself starts.
	 */
	readonly personalProvidersAtStart?: boolean;
}

/**
 * The built-in providers whose sign-in works from a server: with a device code, or with a code that the Member pastes.
 * pi-ai has no field that says this, so Open Ship keeps the list. The other methods need a callback to localhost.
 */
const SERVER_SIGN_INS: Readonly<Record<string, "device-code" | "paste-code">> = {
	anthropic: "paste-code",
	"openai-codex": "device-code",
	"github-copilot": "device-code",
};

/** The options that pi-ai sign-in flows offer for those methods when they ask which method to use. */
const SERVER_METHODS = ["copy_code", "device_code"];

const API_STREAMS: Record<ProviderApi, () => ProviderStreams> = {
	"openai-completions": openAICompletionsApi,
	"openai-responses": openAIResponsesApi,
	"anthropic-messages": anthropicMessagesApi,
};

/**
 * Build the model collection for an Instance config. Throws `InstanceConfigError` when a Model role names a provider
 * or a model that pi-ai does not know.
 */
export async function createInstanceModels(
	config: InstanceConfig,
	options: CreateModelsOptions = {},
): Promise<InstanceModels> {
	const source = options.source ?? "(config)";
	const signIns = config.signIns.key === undefined ? undefined : await openSignIns(config, source, options);
	const personalFiles =
		config.personalSignIns && config.signIns.key !== undefined
			? (options.personalSignIns?.(config.signIns.key) ?? new PersonalSignInFiles(config.personalSignIns.folder, config.signIns.key))
			: undefined;
	const apiKeys = new InMemoryCredentialStore();
	const apiKeyProviders = new Set<string>();
	const collection = buildCollection(
		config,
		new InstanceCredentialStore(apiKeys, apiKeyProviders, signIns, personalFiles),
		options,
	);
	const roles = [...config.modelRoles.values()];
	const extraProviders = new Set((options.extraProviders ?? []).map((p) => p.id));

	const issues: string[] = [];
	for (const role of roles) {
		const path = `model_roles.${role.name}`;
		if (!collection.getProvider(role.provider)) {
			issues.push(`${path}.provider: unknown provider ${role.provider}; add it under providers or use a pi-ai provider`);
		} else if (!collection.getModel(role.provider, role.model)) {
			issues.push(`${path}.model: provider ${role.provider} has no model ${role.model}`);
		}
	}
	for (const role of roles) {
		for (const [providerId, modelId] of role.personal) {
			const path = `model_roles.${role.name}.personal.${providerId}`;
			const provider = collection.getProvider(providerId);
			// A provider that tests add stands in for a built-in one, so its OAuth flow counts.
			const serverSignIn = provider?.auth.oauth !== undefined && (providerId in SERVER_SIGN_INS || extraProviders.has(providerId));
			if (!provider) {
				issues.push(`${path}: unknown provider ${providerId}`);
			} else if (!serverSignIn) {
				issues.push(`${path}: provider ${providerId} has no device-code or paste-code sign-in`);
			} else if (!collection.getModel(providerId, modelId)) {
				issues.push(`${path}: provider ${providerId} has no model ${modelId}`);
			}
		}
	}
	for (const credential of config.credentials.values()) {
		if (credential.type !== "subscription") continue;
		const path = `credentials.${credential.name}`;
		const provider = collection.getProvider(credential.provider);
		if (!provider) {
			issues.push(`${path}.provider: unknown provider ${credential.provider}`);
		} else if (!provider.auth.oauth) {
			issues.push(`${path}.provider: provider ${credential.provider} has no Subscription sign-in; use an api_key credential`);
		} else if (options.checkSubscriptionSignIns !== false && (await readSignIn(signIns, credential.provider, config, source))?.type !== "oauth") {
			issues.push(
				`${path}: no Subscription sign-in is stored for provider ${credential.provider}; run "open-ship login ${credential.provider}"`,
			);
		}
	}
	for (const custom of config.providers.values()) {
		if (custom.pricesFrom === undefined) continue;
		if (config.providers.has(custom.pricesFrom) || !collection.getProvider(custom.pricesFrom)) {
			issues.push(`providers.${custom.name}.prices_from: unknown built-in provider ${custom.pricesFrom}`);
		}
	}
	if (issues.length > 0) throw new InstanceConfigError(source, issues);

	// Store each API key under its provider. A stored credential wins over pi-ai's own environment lookups, so only
	// the variables the Instance config names are used.
	for (const role of roles) {
		const credential = role.credential ? config.credentials.get(role.credential) : undefined;
		if (credential?.type !== "api_key" || config.providers.has(role.provider)) continue;
		apiKeyProviders.add(role.provider);
		await apiKeys.modify(role.provider, async () => ({ type: "api_key", key: credential.key }));
	}

	const personalProviders = [...new Set(roles.flatMap((r) => [...r.personal.keys()]))];
	const fallback = config.personalSignIns?.fallback ?? "instance";
	/** The first of `names` that the Instance config maps and that has no model for `provider`. */
	function unmappedRole(names: readonly ModelRoleName[], provider: string): ModelRoleName | undefined {
		return names.find((name) => {
			const role = config.modelRoles.get(name);
			return role !== undefined && !role.personal.has(provider);
		});
	}
	/** Register the copy of `provider` that calls on the Personal sign-in of `login`; return its ID. */
	function personalProviderOf(provider: string, login: string): string {
		const id = personalProviderId(provider, login);
		if (!collection.getProvider(id)) collection.setProvider(personalProvider(collection.getProvider(provider)!, id));
		return id;
	}
	// The Runs that a restart resumes call these providers before any Run asks for a role.
	const resumed = options.personalProvidersAtStart === false ? [] : ((await personalFiles?.logins()) ?? []);
	for (const login of resumed) {
		for (const provider of personalProviders) personalProviderOf(provider, login);
	}

	return {
		collection,
		role(name, paidBy = INSTANCE_PAYS) {
			const role = config.modelRoles.get(name);
			if (!role) throw new Error(`The Instance config maps no model to the ${name} role`);
			const personalModel = paidBy.type === "personal" ? role.personal.get(paidBy.provider) : undefined;
			if (paidBy.type === "personal" && personalModel !== undefined && personalFiles) {
				return {
					provider: personalProviderOf(paidBy.provider, paidBy.login),
					modelId: personalModel,
					thinking: role.thinking,
					subscription: true,
					paidBy,
				};
			}
			if (paidBy.type === "personal" && instanceNeverPays(config.personalSignIns)) {
				throw new Error(`The ${name} role has no model for ${paidBy.provider}, and with fallback: ${fallback} the Instance Credential pays for nothing`);
			}
			const credential = role.credential ? config.credentials.get(role.credential) : undefined;
			return {
				provider: role.provider,
				modelId: role.model,
				thinking: role.thinking,
				subscription: credential?.type === "subscription",
				paidBy: INSTANCE_PAYS,
			};
		},
		async paidBy(payer, runRoles) {
			if (!personalFiles) return INSTANCE_PAYS;
			const own = payer === undefined ? undefined : await workingProvider(personalFiles, payer);
			const settings = config.personalSignIns;
			if (settings?.fallback === "payer") {
				if (own !== undefined && unmappedRole(runRoles, own) === undefined) return { type: "personal", login: payer!.toLowerCase(), provider: own };
				// No other working Personal sign-in pays for the Run: the Fallback Payer's sign-in pays, or nothing does.
				const login = settings.fallbackPayer;
				const provider = await workingProvider(personalFiles, login);
				if (provider === undefined) return { type: "none", payer: login, fallbackPayer: true };
				const unmapped = unmappedRole(runRoles, provider);
				if (unmapped !== undefined) return { type: "none", payer: login, role: unmapped, provider, fallbackPayer: true };
				return { type: "personal", login, provider, fallbackPayer: true };
			}
			const noSignIn: PaidBy = fallback === "none" ? { type: "none", ...(payer !== undefined && { payer }) } : INSTANCE_PAYS;
			if (payer === undefined || own === undefined) return noSignIn;
			const login = payer.toLowerCase();
			const unmapped = fallback === "none" ? unmappedRole(runRoles, own) : undefined;
			if (unmapped !== undefined) return { type: "none", payer: login, role: unmapped, provider: own };
			return { type: "personal", login, provider: own };
		},
		instanceMayPay(paidBy, runRoles) {
			if (paidBy.type !== "personal") return paidBy.type === "instance";
			return !instanceNeverPays(config.personalSignIns) && unmappedRole(runRoles, paidBy.provider) !== undefined;
		},
		personalSignIns: personalFiles && {
			providers: personalProviders.map((id) => ({ id, name: collection.getProvider(id)!.auth.oauth!.name })),
			read: (login) => personalFiles.read(login),
			async connect(login, provider, interaction, now) {
				if (!personalProviders.includes(provider)) throw new LoginError(`No Model role maps a model to provider ${provider}`);
				const signInCollection = buildCollection(config, personalFiles.connectStore(login, now, interaction.signal), options);
				const deviceId = await (options.deviceId ?? (() => instanceDeviceId(config.dataDir)))();
				await signInCollection.login(provider, "oauth", serverInteraction(interaction), {
					getDeviceId: () => deviceId,
					agentName: "open-ship",
				});
			},
			disconnect: (login) => personalFiles.remove(login),
		},
		estimateCost(provider, modelId, usage) {
			const viaSignIn = roles.some(
				(r) => r.provider === provider && r.credential !== undefined && config.credentials.get(r.credential)?.type === "subscription",
			);
			if (viaSignIn) return 0;
			const reported = Number(usage.cost?.total ?? 0);
			if (reported > 0) return reported;
			const model = collection.getModel(provider, modelId);
			if (!model) return 0;
			return calculateCost(model, structuredClone(usage)).total;
		},
	};
}

/** The provider of the Personal sign-in of `login` when it works; `undefined` when it is missing or needs a reconnect. */
async function workingProvider(files: PersonalSignInStore, login: string): Promise<string | undefined> {
	// A file that the key cannot read is no working sign-in.
	const signIn = await files.read(login).catch(() => undefined);
	return signIn?.state === "working" ? signIn.provider : undefined;
}

function buildCollection(config: InstanceConfig, store: CredentialStore, options: CreateModelsOptions): MutableModels {
	const collection: MutableModels = builtinModels({ credentials: store, identity: { attribution: null } });
	for (const provider of options.extraProviders ?? []) collection.setProvider(provider);
	const roles = [...config.modelRoles.values()];
	for (const custom of config.providers.values()) {
		const credentialName = roles.find((r) => r.provider === custom.name && r.credential)?.credential;
		const credential = credentialName ? config.credentials.get(credentialName) : undefined;
		const key = credential?.type === "api_key" ? credential.key : undefined;
		const modelIds = [...new Set(roles.filter((r) => r.provider === custom.name).map((r) => r.model))];
		// The prices of the built-in model with the same ID, read before any custom provider is set.
		const pricesOf = (id: string) => (custom.pricesFrom === undefined ? undefined : collection.getModel(custom.pricesFrom, id)?.cost);
		collection.setProvider(customProvider(custom, modelIds, key, pricesOf));
	}
	return collection;
}

/** The stored Subscription sign-in of a provider. A store that the key cannot decrypt is an `InstanceConfigError`. */
async function readSignIn(signIns: SignInStore | undefined, provider: string, config: InstanceConfig, source: string) {
	try {
		return await signIns?.read(provider);
	} catch (error) {
		if (!(error instanceof SignInStoreError)) throw error;
		throw new InstanceConfigError(source, [`sign_in_key_env: the key in ${config.signIns.keyEnv} ${error.message}`]);
	}
}

async function openSignIns(config: InstanceConfig, source: string, options: CreateModelsOptions = {}): Promise<SignInStore> {
	if (options.subscriptionSignIns) return options.subscriptionSignIns(config.signIns.key ?? "");
	try {
		return await SignInStore.open(config.signIns.file, config.signIns.key ?? "");
	} catch (error) {
		if (!(error instanceof SignInStoreError)) throw error;
		throw new InstanceConfigError(source, [`sign_in_key_env: the key in ${config.signIns.keyEnv} ${error.message}`]);
	}
}

/**
 * API keys from the Instance config live in memory, under the providers whose Model roles use them. A provider ID
 * `<provider>~<login>` leads to the Personal sign-in of that Member. Every other provider's credential is a
 * Subscription sign-in in the encrypted store.
 */
class InstanceCredentialStore implements CredentialStore {
	readonly #apiKeys: CredentialStore;
	readonly #apiKeyProviders: ReadonlySet<string>;
	readonly #signIns: CredentialStore;
	readonly #personal: PersonalSignInStore | undefined;

	constructor(
		apiKeys: CredentialStore,
		apiKeyProviders: ReadonlySet<string>,
		signIns: CredentialStore | undefined,
		personal: PersonalSignInStore | undefined,
	) {
		this.#apiKeys = apiKeys;
		this.#apiKeyProviders = apiKeyProviders;
		this.#signIns = signIns ?? new InMemoryCredentialStore();
		this.#personal = personal;
	}

	/** The store of a provider ID, and the ID that the store keeps the credential under. */
	#for(providerId: string): [CredentialStore, string] {
		const personal = parsePersonalProviderId(providerId);
		if (personal && this.#personal) return [this.#personal.store(personal.login), personal.provider];
		return [this.#apiKeyProviders.has(providerId) ? this.#apiKeys : this.#signIns, providerId];
	}

	read(providerId: string): Promise<PiCredential | undefined> {
		const [store, id] = this.#for(providerId);
		return store.read(id);
	}

	async list(): Promise<readonly CredentialInfo[]> {
		return [...(await this.#apiKeys.list()), ...(await this.#signIns.list())];
	}

	modify(
		providerId: string,
		fn: (current: PiCredential | undefined) => Promise<PiCredential | undefined>,
	): Promise<PiCredential | undefined> {
		const [store, id] = this.#for(providerId);
		return store.modify(id, fn);
	}

	delete(providerId: string): Promise<void> {
		const [store, id] = this.#for(providerId);
		return store.delete(id);
	}
}

/** The provider ID of the calls on one Member's Personal sign-in. It has no `/`, because usage keys split on it. */
function personalProviderId(provider: string, login: string): string {
	return `${provider}~${login.toLowerCase()}`;
}

function parsePersonalProviderId(id: string): { provider: string; login: string } | undefined {
	const tilde = id.lastIndexOf("~");
	return tilde > 0 ? { provider: id.slice(0, tilde), login: id.slice(tilde + 1) } : undefined;
}

/**
 * A copy of `base` under the provider ID of a Personal sign-in. Its models carry that ID, so pi-ai looks up the
 * credential of each call in the Member's store; the call itself goes to `base` under the provider's own ID.
 */
function personalProvider(base: Provider, id: string): Provider {
	const tagged = <T extends { provider: string }>(model: T): T => ({ ...model, provider: id });
	const own = <T extends { provider: string }>(model: T): T => ({ ...model, provider: base.id });
	return {
		...base,
		id,
		getModels: () => base.getModels().map(tagged),
		...(base.getAllModels && { getAllModels: () => base.getAllModels!().map(tagged) }),
		stream: (model, context, options) => base.stream(own(model), context, options),
		streamSimple: (model, context, options) => base.streamSimple(own(model), context, options),
	};
}

/**
 * Answer what a sign-in flow asks of the program, not of the person: the method (always one that works from a
 * server) and the GitHub Enterprise domain of GitHub Copilot (blank: github.com). Pass the rest to `interaction`.
 */
function serverInteraction(interaction: AuthInteraction): AuthInteraction {
	return {
		...(interaction.signal && { signal: interaction.signal }),
		notify: (event) => interaction.notify(event),
		async prompt(prompt) {
			if (prompt.type === "select") {
				const method = prompt.options.find((o) => SERVER_METHODS.includes(o.id));
				if (!method) throw new LoginError(`The sign-in has no method that works from a server: ${prompt.message}`);
				return method.id;
			}
			if (prompt.type === "text") return "";
			return interaction.prompt(prompt);
		},
	};
}

/** `login` cannot run: the provider is unknown or has no sign-in, or the key is not set. */
export class LoginError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LoginError";
	}
}

/**
 * Run the pi-ai OAuth flow of a provider and store the Subscription sign-in, encrypted, where
 * `options.subscriptionSignIns` keeps it: by default on the data volume. A Model role can then use it through a
 * credential of type `subscription` with this provider.
 */
export async function signIn(
	config: InstanceConfig,
	providerId: string,
	interaction: AuthInteraction,
	options: CreateModelsOptions = {},
): Promise<{ readonly where: string }> {
	checkLogin(config, providerId, options);
	const signIns = await openSignIns(config, options.source ?? "(config)", options);
	const collection = buildCollection(config, signIns, options);
	const deviceId = await (options.deviceId ?? (() => instanceDeviceId(config.dataDir)))();
	await collection.login(providerId, "oauth", interaction, { getDeviceId: () => deviceId, agentName: "open-ship" });
	return { where: signIns.where };
}

/**
 * Throw `LoginError` when `login` cannot run for `providerId`: the sign-in key is not set, or the provider is unknown or
 * has no Subscription sign-in. It reads no store.
 */
export function checkLogin(config: InstanceConfig, providerId: string, options: CreateModelsOptions = {}): void {
	if (config.signIns.key === undefined) {
		throw new LoginError(
			`The environment variable ${config.signIns.keyEnv} is not set. Set it to a long random secret: it encrypts the Subscription sign-ins.`,
		);
	}
	const provider = buildCollection(config, new InMemoryCredentialStore(), options).getProvider(providerId);
	if (!provider) throw new LoginError(`Unknown provider: ${providerId}`);
	if (!provider.auth.oauth) {
		throw new LoginError(`Provider ${providerId} has no Subscription sign-in. Use an api_key credential for it.`);
	}
}

/** A Member's Personal sign-in, without its Credential, as the Operator commands show it. */
export interface PersonalSignInEntry extends PersonalSignInInfo {
	/** The lower-case GitHub login of the Member. */
	readonly login: string;
}

/** An Operator command on the Personal sign-ins cannot run: the key is not set, or a file cannot be read. */
export class PersonalSignInsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PersonalSignInsError";
	}
}

/**
 * The Personal sign-ins by login, from `store`: the files of the data folder by default. Reads each sign-in with the
 * sign-in key; makes no model call.
 */
export async function listPersonalSignIns(
	config: InstanceConfig,
	store: (secret: string) => PersonalSignInStore = (secret) => personalSignInFiles(config, secret),
): Promise<readonly PersonalSignInEntry[]> {
	const files = store(signInKeyOf(config));
	const entries: PersonalSignInEntry[] = [];
	for (const login of (await files.logins()).sort()) {
		const signIn = await files.read(login).catch((error: unknown) => {
			throw new PersonalSignInsError(`Cannot read the Personal sign-in of ${login}: ${errorText(error)}`);
		});
		if (signIn) entries.push({ login, ...signIn });
	}
	return entries;
}

/** Delete the Personal sign-in of a Member from `store` (default: the data folder). `false`: the Member has none. */
export async function removePersonalSignIn(
	config: InstanceConfig,
	login: string,
	store: (secret: string) => PersonalSignInStore = (secret) => personalSignInFiles(config, secret),
): Promise<boolean> {
	return store(signInKeyOf(config))
		.remove(login)
		.catch((error: unknown) => {
			throw new PersonalSignInsError(`Cannot remove the Personal sign-in of ${login}: ${errorText(error)}`);
		});
}

/** The key of the Personal sign-ins. The Operator commands need it also when the config turns Personal sign-ins off. */
function signInKeyOf(config: InstanceConfig): string {
	if (config.signIns.key === undefined) {
		throw new PersonalSignInsError(
			`The environment variable ${config.signIns.keyEnv} is not set. It holds the key of the Personal sign-ins.`,
		);
	}
	return config.signIns.key;
}

/** The Personal sign-in files of the data volume. They are there also when the config turns Personal sign-ins off. */
function personalSignInFiles(config: InstanceConfig, secret: string): PersonalSignInFiles {
	return new PersonalSignInFiles(config.personalSignIns?.folder ?? personalSignInsFolder(config.dataDir), secret);
}

/** A stable ID for this Instance, kept on the data volume. Some sign-in flows (OpenAI) send it. */
async function instanceDeviceId(dataDir: string): Promise<string> {
	const file = join(dataDir, "device-id");
	try {
		return (await readFile(file, "utf8")).trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const id = randomUUID();
	await mkdir(dataDir, { recursive: true });
	await writeFile(file, `${id}\n`);
	return id;
}

/** The result of one Credential's test call in `check-config`. */
export interface CredentialCheck {
	readonly credential: string;
	readonly type: Credential["type"];
	/**
	 * `unused`: no Model role names the Credential, so nothing was called. `not-tested`: Personal sign-ins are on
	 * with `fallback: none` or `payer`, so the Credential pays for nothing and nothing was called.
	 */
	readonly status: "working" | "failing" | "unused" | "not-tested";
	/** The model the test call went to, as `provider/model`. */
	readonly model?: string;
	/** The provider error of a failing Credential. */
	readonly error?: string;
}

/**
 * Make one small test call for each Credential, on the model of the first Model role that names it. With
 * `fallback: none` or `payer` it makes no call, because a Credential pays for nothing then. Throws `InstanceConfigError` when
 * the Instance config is invalid.
 */
export async function checkCredentials(
	config: InstanceConfig,
	options: CreateModelsOptions = {},
): Promise<readonly CredentialCheck[]> {
	const models = await createInstanceModels(config, options);
	const results: CredentialCheck[] = [];
	for (const credential of config.credentials.values()) {
		const base = { credential: credential.name, type: credential.type };
		const role = [...config.modelRoles.values()].find((r) => r.credential === credential.name);
		if (!role) {
			results.push({ ...base, status: "unused" });
			continue;
		}
		if (instanceNeverPays(config.personalSignIns)) {
			results.push({ ...base, status: "not-tested" });
			continue;
		}
		const model = models.collection.getModel(role.provider, role.model)!;
		const name = `${role.provider}/${role.model}`;
		try {
			const reply = await models.collection.completeSimple(
				model,
				{ messages: [{ role: "user", content: "Reply with the word OK.", timestamp: Date.now() }] },
				{ maxTokens: 16, signal: AbortSignal.timeout(60_000) },
			);
			if (reply.stopReason === "error" || reply.stopReason === "aborted") {
				results.push({ ...base, status: "failing", model: name, error: reply.errorMessage ?? reply.stopReason });
			} else {
				results.push({ ...base, status: "working", model: name });
			}
		} catch (error) {
			results.push({ ...base, status: "failing", model: name, error: errorText(error) });
		}
	}
	return results;
}

function errorText(error: unknown): string {
	const parts: string[] = [];
	for (let e: unknown = error; e instanceof Error && parts.length < 4; e = e.cause) parts.push(e.message);
	return parts.join(": ") || String(error);
}

function customProvider(
	custom: CustomProvider,
	modelIds: readonly string[],
	key: string | undefined,
	pricesOf: (id: string) => Model<Api>["cost"] | undefined,
): Provider {
	const models: Model<Api>[] = modelIds.map((id) => ({
		id,
		name: id,
		api: custom.api,
		provider: custom.name,
		baseUrl: custom.baseUrl,
		reasoning: false,
		input: ["text"],
		cost: pricesOf(id) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: custom.contextWindow,
		maxTokens: custom.maxTokens,
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
	}));
	return createProvider({
		id: custom.name,
		baseUrl: custom.baseUrl,
		// Keyless servers (a local Ollama) still need a placeholder key, sent as "Bearer none".
		auth: { apiKey: { name: custom.name, resolve: async () => ({ auth: { apiKey: key ?? "none" } }) } },
		models,
		api: API_STREAMS[custom.api](),
	});
}

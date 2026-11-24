// The Models module wraps pi-ai. It turns the Credentials, custom providers and Model roles of the Instance config
// into one model collection, and it resolves a Model role to the model that does that job.
import {
	createProvider,
	InMemoryCredentialStore,
	type Api,
	type Model,
	type Models,
	type MutableModels,
	type Provider,
	type ProviderStreams,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
	type CustomProvider,
	type InstanceConfig,
	InstanceConfigError,
	type ModelRoleName,
	type ProviderApi,
	type ThinkingLevel,
} from "../instance-config/instance-config.ts";

/** The model a Model role resolves to. */
export interface RoleModel {
	readonly provider: string;
	readonly modelId: string;
	readonly thinking: ThinkingLevel | undefined;
}

export interface InstanceModels {
	/** The pi-ai model collection that every model call goes through. */
	readonly collection: Models;
	/** The model of a Model role; throws for a role the Instance config does not map. */
	role(name: ModelRoleName): RoleModel;
}

export interface CreateModelsOptions {
	/** Providers to add to the built-in ones. Tests pass pi-ai faux providers here. */
	readonly extraProviders?: readonly Provider[];
	/** Where a validation error says the config came from. */
	readonly source?: string;
}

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
	const store = new InMemoryCredentialStore();
	const collection: MutableModels = builtinModels({ credentials: store, identity: { attribution: null } });
	for (const provider of options.extraProviders ?? []) collection.setProvider(provider);

	const roles = [...config.modelRoles.values()];
	for (const custom of config.providers.values()) {
		const credentialName = roles.find((r) => r.provider === custom.name && r.credential)?.credential;
		const key = credentialName ? config.credentials.get(credentialName)?.key : undefined;
		const modelIds = [...new Set(roles.filter((r) => r.provider === custom.name).map((r) => r.model))];
		collection.setProvider(customProvider(custom, modelIds, key));
	}

	const issues: string[] = [];
	for (const role of roles) {
		const path = `model_roles.${role.name}`;
		if (!collection.getProvider(role.provider)) {
			issues.push(`${path}.provider: unknown provider ${role.provider}; add it under providers or use a pi-ai provider`);
		} else if (!collection.getModel(role.provider, role.model)) {
			issues.push(`${path}.model: provider ${role.provider} has no model ${role.model}`);
		}
	}
	if (issues.length > 0) throw new InstanceConfigError(options.source ?? "(config)", issues);

	// Store each API key under its provider. A stored credential wins over pi-ai's own environment lookups, so only
	// the variables the Instance config names are used.
	for (const role of roles) {
		const credential = role.credential ? config.credentials.get(role.credential) : undefined;
		if (!credential || config.providers.has(role.provider)) continue;
		await store.modify(role.provider, async () => ({ type: "api_key", key: credential.key }));
	}

	return {
		collection,
		role(name) {
			const role = config.modelRoles.get(name);
			if (!role) throw new Error(`The Instance config maps no model to the ${name} role`);
			return { provider: role.provider, modelId: role.model, thinking: role.thinking };
		},
	};
}

function customProvider(custom: CustomProvider, modelIds: readonly string[], key: string | undefined): Provider {
	const models: Model<Api>[] = modelIds.map((id) => ({
		id,
		name: id,
		api: custom.api,
		provider: custom.name,
		baseUrl: custom.baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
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

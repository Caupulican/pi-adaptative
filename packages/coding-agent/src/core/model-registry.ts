/** Model registry - manages built-in and custom models and resolves API key/request auth. */

import { registerApiProvider, unregisterApiProviders } from "@caupulican/pi-ai/api-registry";
import { getEnvApiKey, getEnvAuthHeaders } from "@caupulican/pi-ai/env-api-keys";
import { getModels, getProviders } from "@caupulican/pi-ai/models";
import {
	getOAuthProvider,
	type OAuthProviderInterface,
	registerOAuthProvider,
	unregisterOAuthProviders,
} from "@caupulican/pi-ai/oauth";
import type {
	AnthropicMessagesCompat,
	Api,
	KnownProvider,
	Model,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
	SimpleStreamOptions,
} from "@caupulican/pi-ai/types";
import { formatValidationPath } from "@caupulican/pi-ai/validation-path";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { Compile } from "typebox/compile";
import { isDeepStrictEqual } from "util";
import { getAgentDir } from "../config.ts";
import { warnDeprecation } from "../utils/deprecation.ts";
import { stripJsonComments } from "../utils/json.ts";
import { normalizePath } from "../utils/paths.ts";
import type { AuthStatus, AuthStorage, OAuthCredential } from "./auth-storage.ts";
import {
	cloneProviderConfigInput,
	type ModelRegistryContract,
	type ModelRegistryReloadSnapshot,
	type ProviderConfigInput,
	type ResolvedRequestAuth,
} from "./model-registry-contract.ts";
import {
	type ModelOverride,
	type ModelsConfig,
	ModelsConfigSchema,
	type ProviderOverride,
	type ProviderRequestConfig,
} from "./models-config-schema.ts";
import { IndependentObserverSet } from "./observer-dispatch.ts";
import {
	configuredUsageAccount,
	fenceRecoveredProviderApiKey,
	resolveProviderAccountKey,
} from "./provider-admission/account-key.ts";
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "./provider-display-names.ts";
import { bindRegistryRequestHeaders, hasAuthenticationHeaders, hasUsableRequestAuth } from "./request-auth.ts";
import { applyOAuthModelModifier, RequestModelSnapshots } from "./request-model-snapshots.ts";
import {
	clearConfigValueCache,
	getConfigValueEnvVarNames,
	isCommandConfigValue,
	isConfigValueConfigured,
	isLegacyEnvVarNameConfigValue,
	resolveConfigValue,
	resolveConfigValueOrThrow,
	resolveConfigValueUncached,
} from "./resolve-config-value.ts";
import { isCredentialSecretKey } from "./secrets/credential-content-mock.ts";

// Schema for custom model definition
const DEFAULT_MODEL_CONTEXT_WINDOW = 128000;
const DEFAULT_MODEL_MAX_TOKENS = 16384;
/**
 * Context window, tool-call transport and output cap of a user-configured model definition. A value
 * the definition does not declare is filled with a default AND marked as such, so lane-worker
 * eligibility can tell a declared window / tool-call path from a placeholder.
 */
function resolveModelLimitsAndToolCalling(modelDef: {
	contextWindow?: number;
	textToolCallProtocol?: boolean;
	maxTokens?: number;
}): Pick<
	Model<Api>,
	"contextWindow" | "contextWindowDefaulted" | "textToolCallProtocol" | "toolCallingUndeclared" | "maxTokens"
> {
	return {
		contextWindow: modelDef.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
		...(modelDef.contextWindow === undefined ? { contextWindowDefaulted: true } : {}),
		textToolCallProtocol: modelDef.textToolCallProtocol,
		...(modelDef.textToolCallProtocol === undefined ? { toolCallingUndeclared: true } : {}),
		maxTokens: modelDef.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
	};
}
let validateModelsConfig: ReturnType<typeof Compile> | undefined;

function migrateLegacyRegisterProviderConfigValue(providerName: string, field: string, value: string): string {
	if (!isLegacyEnvVarNameConfigValue(value)) return value;
	warnDeprecation(
		`registerProvider("${providerName}") ${field} value "${value}" is treated as a legacy environment variable reference. This will no longer be detected as an environment variable reference in a future release. Pass "$${value}" instead.`,
	);
	return `$${value}`;
}

function migrateLegacyRegisterProviderHeaders(
	providerName: string,
	field: string,
	headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	let migratedHeaders: Record<string, string> | undefined;
	for (const [key, value] of Object.entries(headers)) {
		const migratedValue = migrateLegacyRegisterProviderConfigValue(providerName, `${field} header "${key}"`, value);
		if (migratedValue === value) continue;
		migratedHeaders ??= { ...headers };
		migratedHeaders[key] = migratedValue;
	}
	return migratedHeaders ?? headers;
}

function migrateLegacyRegisterProviderConfigValues(
	providerName: string,
	config: ProviderConfigInput,
): ProviderConfigInput {
	let migratedConfig: ProviderConfigInput | undefined;

	const setMigratedConfigValue = <TKey extends keyof ProviderConfigInput>(
		key: TKey,
		value: ProviderConfigInput[TKey],
	) => {
		migratedConfig ??= { ...config };
		migratedConfig[key] = value;
	};

	if (config.apiKey) {
		const apiKey = migrateLegacyRegisterProviderConfigValue(providerName, "apiKey", config.apiKey);
		if (apiKey !== config.apiKey) {
			setMigratedConfigValue("apiKey", apiKey);
		}
	}

	const headers = migrateLegacyRegisterProviderHeaders(providerName, "headers", config.headers);
	if (headers !== config.headers) {
		setMigratedConfigValue("headers", headers);
	}

	if (config.models) {
		let models: ProviderConfigInput["models"] | undefined;
		for (let index = 0; index < config.models.length; index++) {
			const model = config.models[index];
			const modelHeaders = migrateLegacyRegisterProviderHeaders(
				providerName,
				`model "${model.id}" headers`,
				model.headers,
			);
			if (modelHeaders === model.headers) continue;
			models ??= [...config.models];
			models[index] = { ...model, headers: modelHeaders };
		}
		if (models) {
			setMigratedConfigValue("models", models);
		}
	}

	return migratedConfig ?? config;
}

/** Result of loading custom models from models.json */
interface CustomModelsResult {
	models: Model<Api>[];
	/** Providers with baseUrl/headers/apiKey overrides for built-in models */
	overrides: Map<string, ProviderOverride>;
	/** Per-model overrides: provider -> modelId -> override */
	modelOverrides: Map<string, Map<string, ModelOverride>>;
	error: string | undefined;
}

function emptyCustomModelsResult(error?: string): CustomModelsResult {
	return { models: [], overrides: new Map(), modelOverrides: new Map(), error };
}

function mergeCompat(
	baseCompat: Model<Api>["compat"],
	overrideCompat: ModelOverride["compat"],
): Model<Api>["compat"] | undefined {
	if (!overrideCompat) return baseCompat;

	const base = baseCompat as OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat | undefined;
	const override = overrideCompat as OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat;
	const merged = { ...base, ...override } as OpenAICompletionsCompat | OpenAIResponsesCompat | AnthropicMessagesCompat;

	const baseCompletions = base as OpenAICompletionsCompat | undefined;
	const overrideCompletions = override as OpenAICompletionsCompat;
	const mergedCompletions = merged as OpenAICompletionsCompat;

	if (baseCompletions?.openRouterRouting || overrideCompletions.openRouterRouting) {
		mergedCompletions.openRouterRouting = {
			...baseCompletions?.openRouterRouting,
			...overrideCompletions.openRouterRouting,
		};
	}

	if (baseCompletions?.vercelGatewayRouting || overrideCompletions.vercelGatewayRouting) {
		mergedCompletions.vercelGatewayRouting = {
			...baseCompletions?.vercelGatewayRouting,
			...overrideCompletions.vercelGatewayRouting,
		};
	}

	return merged as Model<Api>["compat"];
}

/**
 * Deep merge a model override into a model.
 * Handles nested objects (cost, compat) by merging rather than replacing.
 */
function applyModelOverride(model: Model<Api>, override: ModelOverride): Model<Api> {
	const result = { ...model };

	// Simple field overrides
	if (override.name !== undefined) result.name = override.name;
	if (override.reasoning !== undefined) result.reasoning = override.reasoning;
	if (override.defaultThinkingLevel !== undefined) result.defaultThinkingLevel = override.defaultThinkingLevel;
	if (override.thinkingLevelMap !== undefined) {
		result.thinkingLevelMap = { ...model.thinkingLevelMap, ...override.thinkingLevelMap };
	}
	if (override.input !== undefined) result.input = override.input as ("text" | "image")[];
	if (override.contextWindow !== undefined) {
		result.contextWindow = override.contextWindow;
		delete result.contextWindowDefaulted;
	}
	if (override.textToolCallProtocol !== undefined) {
		result.textToolCallProtocol = override.textToolCallProtocol;
		delete result.toolCallingUndeclared;
	}
	if (override.maxTokens !== undefined) result.maxTokens = override.maxTokens;
	if (override.samplingParams !== undefined) {
		result.samplingParams = { ...model.samplingParams, ...override.samplingParams };
	}

	// Merge cost (partial override)
	if (override.cost) {
		result.cost = {
			input: override.cost.input ?? model.cost.input,
			output: override.cost.output ?? model.cost.output,
			cacheRead: override.cost.cacheRead ?? model.cost.cacheRead,
			cacheWrite: override.cost.cacheWrite ?? model.cost.cacheWrite,
			tiers: override.cost.tiers ?? model.cost.tiers,
		};
		if (
			override.cost.input !== undefined &&
			override.cost.output !== undefined &&
			override.cost.cacheRead !== undefined &&
			override.cost.cacheWrite !== undefined
		)
			delete result.costDefaulted;
	}

	// Deep merge compat
	result.compat = mergeCompat(model.compat, override.compat);

	return result;
}

/** Clear the config value command cache. Exported for testing. */
export const clearApiKeyCache = clearConfigValueCache;
type OAuthModifier = OAuthProviderInterface["modifyModels"];
type ProviderAuthScan = { models: Model<Api>[]; revision: number; results: Map<string, boolean> };
const reloadSnapshotModifiers = new WeakMap<ModelRegistryReloadSnapshot, Map<string, OAuthModifier>>();
let nextModelRegistryId = 1;

/**
 * Resolves a renamed `:free` catalog model ID when upstream changes a vendor family's free-tier
 * variant suffix (e.g. `inclusionai/ling-3.0-flash-fin:free` -> `inclusionai/ling-3.0-flash-sante:free`).
 * Only activates for `:free` references and only resolves to another `:free` model in the same family.
 */
export function findRenamedFreeTierModel(
	models: readonly Model<Api>[],
	provider: string | undefined,
	modelId: string,
): Model<Api> | undefined {
	const normalizedId = modelId.trim().toLowerCase();
	if (!normalizedId.endsWith(":free")) return undefined;
	const baseId = normalizedId.slice(0, -":free".length);
	if (!baseId) return undefined;
	const lastSlashIndex = baseId.lastIndexOf("/");
	const lastDashIndex = baseId.lastIndexOf("-");
	if (lastDashIndex <= lastSlashIndex + 1) return undefined;
	const familyPrefix = baseId.slice(0, lastDashIndex + 1);
	const providerNorm = provider?.trim().toLowerCase();
	const candidates = providerNorm
		? models.filter((m) => m.kind !== "judge" && m.provider.toLowerCase() === providerNorm)
		: models.filter((m) => m.kind !== "judge");
	const siblingFree = candidates.filter((m) => {
		const id = m.id.toLowerCase();
		if (!id.startsWith(familyPrefix) || !id.endsWith(":free")) return false;
		const variantSuffix = id.slice(familyPrefix.length, -":free".length);
		return variantSuffix.length > 0 && !variantSuffix.includes("/");
	});
	return siblingFree.length === 1 ? siblingFree[0] : undefined;
}

/**
 * Model registry - loads and manages models, resolves API keys via AuthStorage.
 */
export class ModelRegistry implements ModelRegistryContract {
	private readonly refreshListeners = new IndependentObserverSet<() => void>();
	private readonly integrationSourcePrefix = `model-registry:${nextModelRegistryId++}:`;
	private readonly integrationSources = new Set<string>();
	private readonly oauthIntegrationProviders = new Set<string>();
	private baseModels: Model<Api>[] = [];
	private models: Model<Api>[] = [];
	private providerRequestConfigs: Map<string, ProviderRequestConfig> = new Map();
	private modelRequestHeaders: Map<string, Record<string, string>> = new Map();
	private registeredProviders: Map<string, ProviderConfigInput> = new Map();
	private providerModelScopes: Map<string, Set<string>> = new Map();
	private syncedOAuthCredentials: Map<string, OAuthCredential | undefined> = new Map();
	private syncedOAuthModifiers: Map<string, OAuthModifier> = new Map();
	private readonly requestModels = new RequestModelSnapshots();
	private readonly nonOAuthRequestCatalogs = new Map<string, Model<Api>[]>();
	private readonly providerCatalogGenerations = new Map<string, number>();
	private readonly recoveredOAuthGuards = new Map<string, NonNullable<SimpleStreamOptions["requestGuard"]>>();
	private syncedAuthRevision = -1;
	private syncedOAuthProviders: readonly OAuthProviderInterface[] = [];
	private readonly detachedModels = new WeakSet<Model<Api>>();
	private loadError: string | undefined = undefined;
	readonly authStorage: AuthStorage;
	private modelsJsonPath: string | undefined;

	private constructor(authStorage: AuthStorage, modelsJsonPath: string | undefined) {
		this.authStorage = authStorage;
		this.modelsJsonPath = modelsJsonPath ? normalizePath(modelsJsonPath) : undefined;
		this.loadModels();
	}

	static create(authStorage: AuthStorage, modelsJsonPath: string = join(getAgentDir(), "models.json")): ModelRegistry {
		return new ModelRegistry(authStorage, modelsJsonPath);
	}

	static inMemory(authStorage: AuthStorage): ModelRegistry {
		return new ModelRegistry(authStorage, undefined);
	}

	subscribeRefresh(listener: () => void): () => void {
		return this.refreshListeners.subscribe(listener);
	}

	/**
	 * Reload models from disk (built-in + custom from models.json).
	 */
	refresh(): void {
		this.providerRequestConfigs.clear();
		this.modelRequestHeaders.clear();
		this.loadError = undefined;

		this.clearOwnedIntegrations();

		this.loadBaseModels();

		for (const [providerName, config] of this.registeredProviders.entries()) {
			this.applyProviderRequestConfig(providerName, config);
		}

		this.recomputeModels();
		this.refreshListeners.notify(
			(listener) => listener(),
			() => process.stderr.write("Model registry refresh observer failed.\n"),
		);
	}

	/**
	 * Get any error from loading models.json (undefined if no error).
	 */
	getError(): string | undefined {
		return this.loadError;
	}

	private loadModels(): void {
		this.loadBaseModels();
		this.recomputeModels();
	}

	private loadBaseModels(): void {
		// Load custom models and overrides from models.json
		const {
			models: customModels,
			overrides,
			modelOverrides,
			error,
		} = this.modelsJsonPath ? this.loadCustomModels(this.modelsJsonPath) : emptyCustomModelsResult();

		if (error) {
			this.loadError = error;
			// Keep built-in models even if custom models failed to load
		}

		const builtInModels = this.loadBuiltInModels(overrides, modelOverrides);
		this.baseModels = this.mergeCustomModels(builtInModels, customModels);
	}

	private computeModels(registeredProviders: ReadonlyMap<string, ProviderConfigInput>, withoutOAuthProvider?: string) {
		let models = this.baseModels.slice();
		const synced = new Map<string, OAuthCredential | undefined>();
		const modifiers = new Map<string, OAuthModifier>();
		const syncOAuth = (id: string, oauthProvider: Pick<OAuthProviderInterface, "modifyModels">) => {
			const cred = this.authStorage.get(id);
			const clonedCred = cred?.type === "oauth" ? structuredClone(cred) : undefined;
			if (clonedCred) models = applyOAuthModelModifier(models, clonedCred, oauthProvider);
			synced.set(id, clonedCred);
			modifiers.set(id, oauthProvider.modifyModels);
		};
		for (const oauthProvider of this.authStorage.getOAuthProviders()) {
			if (
				!oauthProvider.modifyModels ||
				oauthProvider.id === withoutOAuthProvider ||
				this.oauthIntegrationProviders.has(oauthProvider.id) ||
				registeredProviders.get(oauthProvider.id)?.oauth !== undefined
			)
				continue;
			syncOAuth(oauthProvider.id, oauthProvider);
		}
		for (const [providerName, config] of registeredProviders.entries()) {
			models = this.applyRegisteredProviderModels(models, providerName, config);
			if (providerName !== withoutOAuthProvider && config.oauth?.modifyModels) syncOAuth(providerName, config.oauth);
		}
		return { models, synced, modifiers };
	}

	private recomputeModels(): void {
		const { models, synced, modifiers } = this.computeModels(this.registeredProviders);
		this.publishModels(models, synced, modifiers);
	}

	private publishModels(
		models: Model<Api>[],
		synced: Map<string, OAuthCredential | undefined>,
		modifiers: Map<string, OAuthModifier>,
	): void {
		const group = (list: readonly Model<Api>[]) => {
			const map = new Map<string, Model<Api>[]>();
			for (const m of list) (map.get(m.provider) ?? map.set(m.provider, []).get(m.provider)!).push(m);
			return map;
		};
		const [previous, next] = [group(this.models), group(models)];
		for (const p of new Set([...previous.keys(), ...next.keys()])) {
			if (!isDeepStrictEqual(previous.get(p), next.get(p)))
				this.providerCatalogGenerations.set(p, (this.providerCatalogGenerations.get(p) ?? 0) + 1);
		}
		this.models = models;
		this.syncedOAuthCredentials = synced;
		this.syncedOAuthModifiers = modifiers;
		this.syncedAuthRevision = this.authStorage.changeRevision;
		this.syncedOAuthProviders = this.authStorage.getOAuthProviders();
		this.requestModels.publishRegistry(models);
		this.nonOAuthRequestCatalogs.clear();
	}

	private isProviderOAuthUnsynced(
		providerId: string,
		modifyModels: OAuthModifier,
		activeModifierIds: Set<string>,
	): boolean {
		activeModifierIds.add(providerId);
		const cred = this.authStorage.get(providerId);
		const oauthCred = cred?.type === "oauth" ? cred : undefined;
		if (!this.syncedOAuthCredentials.has(providerId)) return oauthCred !== undefined;
		if (!isDeepStrictEqual(this.syncedOAuthCredentials.get(providerId), oauthCred)) return true;
		return oauthCred !== undefined && this.syncedOAuthModifiers.get(providerId) !== modifyModels;
	}

	private hasUnsyncedOAuthModels(): boolean {
		const oauthProviders = this.authStorage.getOAuthProviders();
		const overridden = (id: string) =>
			this.oauthIntegrationProviders.has(id) || this.registeredProviders.get(id)?.oauth !== undefined;
		if (
			this.syncedAuthRevision !== undefined &&
			this.syncedAuthRevision === this.authStorage.changeRevision &&
			oauthProviders.length === this.syncedOAuthProviders.length &&
			oauthProviders.every(
				(p, index) =>
					p === this.syncedOAuthProviders[index] &&
					(overridden(p.id) || this.syncedOAuthModifiers.get(p.id) === p.modifyModels),
			)
		)
			return false;
		const activeModifierIds = new Set<string>();
		for (const oauthProvider of oauthProviders) {
			if (!oauthProvider.modifyModels || overridden(oauthProvider.id)) continue;
			if (this.isProviderOAuthUnsynced(oauthProvider.id, oauthProvider.modifyModels, activeModifierIds)) return true;
		}
		for (const [providerName, config] of this.registeredProviders.entries()) {
			if (!config.oauth?.modifyModels) continue;
			if (this.isProviderOAuthUnsynced(providerName, config.oauth.modifyModels, activeModifierIds)) return true;
		}
		for (const [providerId, syncedCred] of this.syncedOAuthCredentials.entries()) {
			if (!activeModifierIds.has(providerId) && syncedCred !== undefined) return true;
		}
		return false;
	}

	/** Keep provider models in sync when AuthStorage refreshes or replaces OAuth credentials. */
	private syncOAuthModels(): void {
		if (!this.hasUnsyncedOAuthModels()) return;
		this.recomputeModels();
	}

	/** Load built-in models and apply provider/model overrides */
	private loadBuiltInModels(
		overrides: Map<string, ProviderOverride>,
		modelOverrides: Map<string, Map<string, ModelOverride>>,
	): Model<Api>[] {
		return getProviders().flatMap((provider) => {
			const models = getModels(provider as KnownProvider) as Model<Api>[];
			const providerOverride = overrides.get(provider);
			const perModelOverrides = modelOverrides.get(provider);

			return models.map((m) => {
				let model = m;

				// Apply provider-level baseUrl/headers/compat override
				if (providerOverride) {
					model = {
						...model,
						baseUrl: providerOverride.baseUrl ?? model.baseUrl,
						compat: mergeCompat(model.compat, providerOverride.compat),
					};
				}

				// Apply per-model override
				const modelOverride = perModelOverrides?.get(m.id);
				if (modelOverride) model = applyModelOverride(model, modelOverride);

				return model;
			});
		});
	}

	/** Merge custom models into built-in list by provider+id (custom wins on conflicts). */
	private mergeCustomModels(builtInModels: Model<Api>[], customModels: Model<Api>[]): Model<Api>[] {
		const merged = [...builtInModels];
		for (const customModel of customModels) {
			const existingIndex = merged.findIndex((m) => m.provider === customModel.provider && m.id === customModel.id);
			if (existingIndex >= 0) merged[existingIndex] = customModel;
			else merged.push(customModel);
		}
		return merged;
	}

	private loadCustomModels(modelsJsonPath: string): CustomModelsResult {
		if (!existsSync(modelsJsonPath)) return emptyCustomModelsResult();

		try {
			const content = readFileSync(modelsJsonPath, "utf-8");
			const parsed = JSON.parse(stripJsonComments(content)) as unknown;

			validateModelsConfig ??= Compile(ModelsConfigSchema);
			if (!validateModelsConfig.Check(parsed)) {
				const errors =
					validateModelsConfig
						.Errors(parsed)
						.map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
						.join("\n") || "Unknown schema error";
				return emptyCustomModelsResult(
					`Custom models were not loaded: a setting has the wrong format.\n${errors}\n\nFile: ${modelsJsonPath}`,
				);
			}

			const config = parsed as ModelsConfig;

			// Additional validation
			this.validateConfig(config);

			const overrides = new Map<string, ProviderOverride>();
			const modelOverrides = new Map<string, Map<string, ModelOverride>>();

			for (const [providerName, providerConfig] of Object.entries(config.providers)) {
				if (providerConfig.baseUrl || providerConfig.compat) {
					overrides.set(providerName, {
						baseUrl: providerConfig.baseUrl,
						compat: providerConfig.compat,
					});
				}

				this.storeProviderRequestConfig(providerName, providerConfig);

				if (providerConfig.modelOverrides) {
					modelOverrides.set(providerName, new Map(Object.entries(providerConfig.modelOverrides)));
					for (const [modelId, modelOverride] of Object.entries(providerConfig.modelOverrides)) {
						this.storeModelHeaders(providerName, modelId, modelOverride.headers);
					}
				}
			}

			return { models: this.parseModels(config), overrides, modelOverrides, error: undefined };
		} catch (error) {
			if (error instanceof SyntaxError) {
				return emptyCustomModelsResult(
					`Custom models were not loaded: the file is not valid JSON.\nDetail: ${error.message}\n\nFile: ${modelsJsonPath}`,
				);
			}
			return emptyCustomModelsResult(
				`Custom models were not loaded.\nDetail: ${error instanceof Error ? error.message : error}\n\nFile: ${modelsJsonPath}`,
			);
		}
	}

	private validateConfig(config: ModelsConfig): void {
		const builtInProviders = new Set<string>(getProviders());

		for (const [providerName, providerConfig] of Object.entries(config.providers)) {
			const isBuiltIn = builtInProviders.has(providerName);
			const hasProviderApi = !!providerConfig.api;
			const models = providerConfig.models ?? [];
			const hasModelOverrides =
				providerConfig.modelOverrides && Object.keys(providerConfig.modelOverrides).length > 0;

			if (models.length === 0) {
				// Override-only config: needs baseUrl, headers, compat, modelOverrides, or some combination.
				if (!providerConfig.baseUrl && !providerConfig.headers && !providerConfig.compat && !hasModelOverrides) {
					throw new Error(
						`Provider ${providerName}: must specify "baseUrl", "headers", "compat", "modelOverrides", or "models".`,
					);
				}
			} else if (!isBuiltIn) {
				// Non-built-in providers with custom models require endpoint + auth.
				if (!providerConfig.baseUrl) {
					throw new Error(`Provider ${providerName}: "baseUrl" is required when defining custom models.`);
				}
				if (!providerConfig.apiKey) {
					throw new Error(`Provider ${providerName}: "apiKey" is required when defining custom models.`);
				}
			}
			// Built-in providers with custom models: baseUrl/apiKey/api are optional,
			// inherited from built-in models. Auth comes from env vars / auth storage.

			for (const modelDef of models) {
				const hasModelApi = !!modelDef.api;

				if (!hasProviderApi && !hasModelApi && !isBuiltIn) {
					throw new Error(
						`Provider ${providerName}, model ${modelDef.id}: no "api" specified. Set at provider or model level.`,
					);
				}
				// For built-in providers, api is optional — inherited from built-in models.

				if (!modelDef.id) throw new Error(`Provider ${providerName}: model missing "id"`);
				// Validate contextWindow/maxTokens only if provided (they have defaults)
				if (modelDef.contextWindow !== undefined && modelDef.contextWindow <= 0)
					throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid contextWindow`);
				if (modelDef.maxTokens !== undefined && modelDef.maxTokens <= 0)
					throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid maxTokens`);
			}
		}
	}

	private parseModels(config: ModelsConfig): Model<Api>[] {
		const models: Model<Api>[] = [];
		const builtInProviders = new Set<string>(getProviders());

		// Cache built-in defaults (api, baseUrl) per provider, extracted from first model.
		const builtInDefaultsCache = new Map<string, { api: string; baseUrl: string }>();
		const getBuiltInDefaults = (providerName: string): { api: string; baseUrl: string } | undefined => {
			if (!builtInProviders.has(providerName)) return undefined;
			if (builtInDefaultsCache.has(providerName)) return builtInDefaultsCache.get(providerName);
			const builtIn = getModels(providerName as KnownProvider) as Model<Api>[];
			if (builtIn.length === 0) return undefined;
			const defaults = { api: builtIn[0].api, baseUrl: builtIn[0].baseUrl };
			builtInDefaultsCache.set(providerName, defaults);
			return defaults;
		};

		for (const [providerName, providerConfig] of Object.entries(config.providers)) {
			const modelDefs = providerConfig.models ?? [];
			if (modelDefs.length === 0) continue; // Override-only, no custom models

			const builtInDefaults = getBuiltInDefaults(providerName);

			for (const modelDef of modelDefs) {
				const api = modelDef.api ?? providerConfig.api ?? builtInDefaults?.api;
				if (!api) continue;

				const baseUrl = modelDef.baseUrl ?? providerConfig.baseUrl ?? builtInDefaults?.baseUrl;
				if (!baseUrl) continue;

				const compat = mergeCompat(providerConfig.compat, modelDef.compat);
				this.storeModelHeaders(providerName, modelDef.id, modelDef.headers);

				const defaultCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
				models.push({
					id: modelDef.id,
					name: modelDef.name ?? modelDef.id,
					api: api as Api,
					provider: providerName,
					baseUrl,
					reasoning: modelDef.reasoning ?? false,
					defaultThinkingLevel: modelDef.defaultThinkingLevel,
					thinkingLevelMap: modelDef.thinkingLevelMap,
					input: (modelDef.input ?? ["text"]) as ("text" | "image")[],
					cost: modelDef.cost ?? defaultCost,
					...(modelDef.cost === undefined ? { costDefaulted: true } : {}),
					...resolveModelLimitsAndToolCalling(modelDef),
					samplingParams: modelDef.samplingParams,
					headers: undefined,
					compat,
				} as Model<Api>);
			}
		}

		return models;
	}

	private detachModelAt(index: number, models = this.models): Model<Api> {
		const model = models[index]!;
		if (this.detachedModels.has(model)) return model;
		const cloned = structuredClone(model);
		models[index] = cloned;
		this.detachedModels.add(cloned);
		this.requestModels.publishRegistry([cloned]);
		return cloned;
	}

	private startAuthScan(): ProviderAuthScan {
		return { models: this.models, revision: this.authStorage.changeRevision, results: new Map() };
	}

	private conversationalModels(availableOnly: boolean): Model<Api>[] {
		this.syncOAuthModels();
		const models = this.models;
		const scan = availableOnly ? this.startAuthScan() : undefined;
		const listed: Model<Api>[] = [];
		for (let i = 0; i < models.length; i++) {
			const model = models[i]!;
			if (model.kind === "judge" || (scan && !this.hasScopedAuth(model, scan))) continue;
			listed.push(this.detachModelAt(i, models));
		}
		return listed;
	}

	/** Built-in and custom conversational models. Only find() resolves System One judges by ID. */
	getAll(): Model<Api>[] {
		return this.conversationalModels(false);
	}

	/** Share stable auth checks within one listing. Scope and headers belong to each model. */
	getAvailable(): Model<Api>[] {
		return this.conversationalModels(true);
	}

	/** Known request credentials for the exposure boundary, without refreshing providers or running commands. */
	getKnownCredentialValues(): string[] {
		try {
			this.syncOAuthModels();
		} catch {}
		const providers = new Set([
			...this.models.map((model) => model.provider),
			...this.registeredProviders.keys(),
			...this.providerRequestConfigs.keys(),
		]);
		const values = new Set(this.authStorage.getKnownCredentialValues(providers));
		const addConfigValue = (configured: string | undefined): string | undefined => {
			if (!configured) return undefined;
			const resolved = resolveConfigValue(configured, "cached-only");
			if (resolved) values.add(resolved);
			return resolved;
		};
		const addHeaders = (headers: Record<string, string> | undefined): void => {
			if (!headers) return;
			for (const [name, value] of Object.entries(headers)) {
				if (!isCredentialSecretKey(name)) continue;
				const resolved = addConfigValue(value);
				const bearer = /^Bearer\s+(.+)$/iu.exec(resolved ?? "")?.[1];
				if (bearer) values.add(bearer);
			}
		};
		for (const config of this.providerRequestConfigs.values()) {
			addConfigValue(config.apiKey);
			addHeaders(config.headers);
		}
		for (const headers of this.modelRequestHeaders.values()) addHeaders(headers);
		for (const model of this.models) addHeaders(model.headers);
		return [...values];
	}

	/** Restrict one provider to an exact, externally verified set of model IDs. */
	setProviderModelScope(provider: string, modelIds: Iterable<string> | undefined): void {
		if (modelIds === undefined) {
			this.providerModelScopes.delete(provider);
			return;
		}
		this.providerModelScopes.set(
			provider,
			new Set([...modelIds].map((id) => id.trim()).filter((id) => id.length > 0)),
		);
	}

	getProviderModelScope(provider: string): string[] | undefined {
		const scope = this.providerModelScopes.get(provider);
		return scope ? [...scope] : undefined;
	}

	/**
	 * Find a model by provider and ID, self-healing renamed `:free` catalog variants.
	 */
	find(provider: string, modelId: string): Model<Api> | undefined {
		this.syncOAuthModels();
		const exact = this.models.findIndex((m) => m.provider === provider && m.id === modelId);
		const match = exact >= 0 ? exact : this.models.indexOf(findRenamedFreeTierModel(this.models, provider, modelId)!);
		return match >= 0 ? this.detachModelAt(match) : undefined;
	}

	/** Whether the provider's verified model scope, when one is set, offers this model. */
	isModelInProviderScope(model: Model<Api>): boolean {
		const scope = this.providerModelScopes.get(model.provider);
		return !scope || scope.has(model.id);
	}

	hasConfiguredAuth(model: Model<Api>): boolean {
		return this.hasScopedAuth(model);
	}

	private hasScopedAuth(model: Model<Api>, scan?: ProviderAuthScan): boolean {
		if (!this.isModelInProviderScope(model)) return false;
		return model.provider === "llama-cpp" || this.hasCredential(model, scan);
	}

	private hasCredential(model: Model<Api>, scan?: ProviderAuthScan): boolean {
		const { provider } = model;
		const reuse =
			scan && scan.models === this.models && this.authStorage.canReuseAuthCheck?.(provider, scan.revision);
		let configured = reuse ? scan.results.get(provider) : undefined;
		if (configured === undefined) {
			const key = this.providerRequestConfigs.get(provider)?.apiKey;
			configured = this.authStorage.hasAuth(provider) || (key !== undefined && isConfigValueConfigured(key));
			if (reuse) scan.results.set(provider, configured);
		}
		return configured || (model.headers !== undefined && hasAuthenticationHeaders(model.headers));
	}

	getAuthenticatedProviders(): string[] {
		this.syncOAuthModels();
		const providers = new Set<string>();
		const scan = this.startAuthScan();
		for (const model of this.models) {
			if (!providers.has(model.provider) && this.hasCredential(model, scan)) providers.add(model.provider);
		}
		return [...providers].sort((left, right) => left.localeCompare(right));
	}

	canUseResolvedRequestAuth(
		model: Model<Api>,
		auth: ResolvedRequestAuth,
	): auth is Extract<ResolvedRequestAuth, { ok: true }> {
		return auth.ok && (hasUsableRequestAuth(auth) || (!this.isUsingOAuth(model) && this.hasConfiguredAuth(model)));
	}

	private getModelRequestKey(provider: string, modelId: string): string {
		return `${provider}:${modelId}`;
	}

	private storeProviderRequestConfig(
		providerName: string,
		config: {
			apiKey?: string;
			headers?: Record<string, string>;
			authHeader?: boolean;
		},
	): void {
		if (!config.apiKey && !config.headers && !config.authHeader) return;

		this.providerRequestConfigs.set(providerName, {
			apiKey: config.apiKey,
			headers: config.headers,
			authHeader: config.authHeader,
		});
	}

	private storeModelHeaders(providerName: string, modelId: string, headers?: Record<string, string>): void {
		const key = this.getModelRequestKey(providerName, modelId);
		if (!headers || Object.keys(headers).length === 0) {
			this.modelRequestHeaders.delete(key);
			return;
		}
		this.modelRequestHeaders.set(key, headers);
	}

	/**
	 * Get API key and request headers for a model.
	 */
	async getApiKeyAndHeaders(model: Model<Api>, options?: { accountListing?: boolean }): Promise<ResolvedRequestAuth> {
		try {
			const previousCredential = structuredClone(this.authStorage.get(model.provider));
			const previousRuntimeApiKey = this.authStorage.getRuntimeApiKey(model.provider);
			const apiKeyFromAuthStorage = await this.authStorage.getApiKey(model.provider, { includeFallback: false });
			this.syncOAuthModels();
			const providerConfig = this.providerRequestConfigs.get(model.provider);
			const apiKey =
				apiKeyFromAuthStorage ??
				(providerConfig?.apiKey
					? resolveConfigValueOrThrow(providerConfig.apiKey, `API key for provider "${model.provider}"`)
					: undefined);
			const credential = this.authStorage.get(model.provider);
			const oauthProvider = getOAuthProvider(model.provider);
			const runtimeApiKey = this.authStorage.getRuntimeApiKey(model.provider);
			if (
				previousRuntimeApiKey !== runtimeApiKey ||
				(!isDeepStrictEqual(previousCredential, credential) &&
					!(previousCredential?.type === "oauth" && credential?.type === "oauth"))
			) {
				throw new Error(`Credentials changed while resolving ${model.provider}/${model.id}; retry the request`);
			}
			const runtimeOverride = Boolean(runtimeApiKey);
			const oauthCredential = credential?.type === "oauth" && !runtimeOverride ? credential : undefined;
			if (oauthCredential && oauthProvider?.getApiKey(oauthCredential) !== apiKeyFromAuthStorage) {
				throw new Error(`Credentials changed while resolving ${model.provider}/${model.id}; retry the request`);
			}
			let catalog = this.models;
			if (runtimeOverride && credential?.type === "oauth") {
				let nonOAuthCatalog = this.nonOAuthRequestCatalogs.get(model.provider);
				if (!nonOAuthCatalog) {
					nonOAuthCatalog = this.computeModels(this.registeredProviders, model.provider).models;
					this.nonOAuthRequestCatalogs.set(model.provider, nonOAuthCatalog);
				}
				catalog = nonOAuthCatalog;
			}
			const requestModel = this.requestModels.resolve(model, catalog, oauthProvider, oauthCredential);

			const headersFor = (id: string) => this.modelRequestHeaders.get(this.getModelRequestKey(model.provider, id));
			const configuredHeaders = headersFor(model.id);
			const requestHeaders = bindRegistryRequestHeaders(
				requestModel,
				providerConfig,
				configuredHeaders,
				apiKey,
				credential?.type === "api_key" ? credential.key : undefined,
			);
			const oauthRequest = apiKeyFromAuthStorage
				? this.authStorage.getOAuthRequestProjection(model.provider, apiKeyFromAuthStorage)
				: {};
			const generation = this.providerCatalogGenerations.get(model.provider);
			const capturedCredential = structuredClone(credential);
			const capturedProviderConfig = structuredClone(providerConfig);
			const capturedModelHeaders = structuredClone(configuredHeaders);
			return {
				ok: true,
				model: requestModel,
				apiKey,
				headers: requestHeaders.headers,
				...(options?.accountListing && requestHeaders.configInputs.reusable
					? {
							accountListingIncludes: this.requestModels.bindAccountListing(
								model,
								requestModel,
								catalog,
								Boolean(oauthCredential && oauthProvider?.modifyModels),
								headersFor,
							),
						}
					: {}),
				...(!requestHeaders.configInputs.reusable ? { canCacheAccountIdentity: false } : {}),
				...oauthRequest,
				providerAccountKey: resolveProviderAccountKey(this.authStorage, model.provider, apiKey),
				requestGuard: (_model, signal, activeApiKey) => {
					signal?.throwIfAborted();
					const staleMsg = `Model or credentials changed before sending ${model.provider}/${model.id}; retry the request`;
					if (
						generation !== this.providerCatalogGenerations.get(model.provider) ||
						!requestHeaders.configInputs.current() ||
						!isDeepStrictEqual(requestHeaders.environment, getEnvAuthHeaders(model.provider)) ||
						runtimeApiKey !== this.authStorage.getRuntimeApiKey(model.provider) ||
						!isDeepStrictEqual(capturedProviderConfig, this.providerRequestConfigs.get(model.provider)) ||
						!isDeepStrictEqual(capturedModelHeaders, headersFor(model.id))
					)
						throw new Error(staleMsg);
					if (activeApiKey !== undefined && activeApiKey !== apiKey) {
						const recovered = this.recoveredOAuthGuards.get(
							`${model.provider}\0${model.id}\0${apiKey ?? ""}\0${activeApiKey}`,
						);
						if (!recovered) throw new Error(staleMsg);
						return recovered(_model, signal, activeApiKey);
					}
					if (
						(!runtimeApiKey && !credential && getEnvApiKey(model.provider) !== apiKeyFromAuthStorage) ||
						!isDeepStrictEqual(capturedCredential, this.authStorage.get(model.provider)) ||
						(oauthCredential !== undefined && Date.now() >= oauthCredential.expires)
					)
						throw new Error(staleMsg);
					return undefined;
				},
			};
		} catch (error) {
			try {
				this.syncOAuthModels();
			} catch {}
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	/** Recover a locally stored OAuth credential rejected by the provider. */
	async recoverRejectedOAuthApiKey(
		model: Model<Api>,
		rejectedApiKey: string,
		expectedAccountKey?: string,
	): Promise<string | undefined> {
		const recovered = fenceRecoveredProviderApiKey(
			this.authStorage,
			model.provider,
			await this.authStorage.recoverRejectedOAuthApiKey(model.provider, rejectedApiKey),
			expectedAccountKey,
		);
		if (!recovered) return undefined;
		const refreshed = await this.getApiKeyAndHeaders(model);
		// A key-only retry cannot change the admitted endpoint, protocol, capabilities or identity headers.
		if (!refreshed.ok || refreshed.apiKey !== recovered || !isDeepStrictEqual(refreshed.model, model))
			return undefined;
		if (refreshed.requestGuard) {
			const key = `${model.provider}\0${model.id}\0${rejectedApiKey}\0${recovered}`;
			this.recoveredOAuthGuards.delete(key);
			this.recoveredOAuthGuards.set(key, refreshed.requestGuard);
			if (this.recoveredOAuthGuards.size > 32) {
				const oldest = this.recoveredOAuthGuards.keys().next().value;
				if (oldest !== undefined) this.recoveredOAuthGuards.delete(oldest);
			}
		}
		return recovered;
	}

	/** Auth status for a provider without executing command-backed config values. */
	getProviderAuthStatus(provider: string): AuthStatus {
		const authStatus = this.authStorage.getAuthStatus(provider);
		if (authStatus.source) return authStatus;
		if (provider === "llama-cpp") return { configured: true, source: "runtime", label: "no API key required" };
		const providerApiKey = this.providerRequestConfigs.get(provider)?.apiKey;
		if (!providerApiKey) return authStatus;

		if (isCommandConfigValue(providerApiKey)) {
			return { configured: true, source: "models_json_command" };
		}

		const envVarNames = getConfigValueEnvVarNames(providerApiKey);
		if (envVarNames.length > 0) {
			return isConfigValueConfigured(providerApiKey)
				? { configured: true, source: "environment", label: envVarNames.join(", ") }
				: { configured: false };
		}

		return { configured: true, source: "models_json_key" };
	}

	/** Get display name for a provider. */
	getProviderDisplayName(provider: string): string {
		const registeredProvider = this.registeredProviders.get(provider);
		const oauthProvider = this.authStorage.getOAuthProviders().find((p) => p.id === provider);

		return (
			registeredProvider?.name ??
			registeredProvider?.oauth?.name ??
			oauthProvider?.name ??
			BUILT_IN_PROVIDER_DISPLAY_NAMES[provider] ??
			provider
		);
	}

	/** Configured request credential, consulted for account identity after storage and environment credentials. */
	getConfiguredUsageAccount(provider: string, prepare: boolean): ReturnType<typeof configuredUsageAccount> {
		return configuredUsageAccount(provider, this.providerRequestConfigs.get(provider), prepare);
	}

	/** Get API key for a provider. */
	async getApiKeyForProvider(provider: string): Promise<string | undefined> {
		if (provider === "llama-cpp") {
			return undefined;
		}
		let apiKey: string | undefined;
		try {
			apiKey = await this.authStorage.getApiKey(provider, { includeFallback: false });
		} finally {
			try {
				this.syncOAuthModels();
			} catch {}
		}
		if (apiKey !== undefined) {
			return apiKey;
		}

		const providerApiKey = this.providerRequestConfigs.get(provider)?.apiKey;
		return providerApiKey ? resolveConfigValueUncached(providerApiKey) : undefined;
	}

	/** Check if a model is using OAuth credentials (subscription). */
	isUsingOAuth(model: Model<Api>): boolean {
		if (this.authStorage.getRuntimeApiKey(model.provider)) return false;
		const cred = this.authStorage.get(model.provider);
		return cred?.type === "oauth";
	}

	/** Check if a model uses OAuth backed by a real subscription rather than an API-key mint. */
	isUsingSubscription(model: Model<Api>): boolean {
		if (!this.isUsingOAuth(model)) return false;
		const oauthProvider = this.authStorage.getOAuthProviders().find((p) => p.id === model.provider);
		return oauthProvider?.isSubscription === true;
	}

	/** Dynamically register/override models, endpoints, or OAuth providers. */
	registerProvider(providerName: string, config: ProviderConfigInput): void {
		const migratedConfig = migrateLegacyRegisterProviderConfigValues(providerName, config);
		this.validateProviderConfig(providerName, migratedConfig);
		const existing = this.registeredProviders.get(providerName);
		const mergedConfig = this.mergeRegisteredProviderConfig(providerName, migratedConfig);
		const nextRegisteredProviders = new Map(this.registeredProviders);
		nextRegisteredProviders.set(providerName, mergedConfig);
		const computed = this.computeModels(nextRegisteredProviders);
		if (migratedConfig.models && migratedConfig.models.length > 0 && existing?.models) {
			for (const oldModel of existing.models) {
				if (!existing.modelOverrides?.[oldModel.id]?.headers)
					this.storeModelHeaders(providerName, oldModel.id, undefined);
			}
		}
		this.applyProviderRequestConfig(providerName, mergedConfig);
		this.registeredProviders = nextRegisteredProviders;
		this.publishModels(computed.models, computed.synced, computed.modifiers);
	}

	/** Capture all mutable registry state before a runtime generation is rebuilt. */
	createReloadSnapshot(): ModelRegistryReloadSnapshot {
		const snapshot: ModelRegistryReloadSnapshot = {
			baseModels: cloneModels(this.baseModels),
			models: cloneModels(this.models),
			providerRequestConfigs: cloneMapValues(this.providerRequestConfigs, (config) => ({ ...config })),
			modelRequestHeaders: cloneMapValues(this.modelRequestHeaders, (headers) => ({ ...headers })),
			registeredProviders: cloneMapValues(this.registeredProviders, cloneProviderConfigInput),
			providerModelScopes: cloneMapValues(this.providerModelScopes, (modelIds) => new Set(modelIds)),
			syncedOAuthCredentials: cloneMapValues(this.syncedOAuthCredentials, cloneOptionalCred),
			loadError: this.loadError,
		};
		reloadSnapshotModifiers.set(snapshot, new Map(this.syncedOAuthModifiers));
		return snapshot;
	}

	/** Restore a captured generation, including global API/OAuth registrations. */
	restoreReloadSnapshot(snapshot: ModelRegistryReloadSnapshot): void {
		this.baseModels = cloneModels(snapshot.baseModels);
		this.providerRequestConfigs = cloneMapValues(snapshot.providerRequestConfigs, (config) => ({ ...config }));
		this.modelRequestHeaders = cloneMapValues(snapshot.modelRequestHeaders, (headers) => ({ ...headers }));
		this.registeredProviders = cloneMapValues(snapshot.registeredProviders, cloneProviderConfigInput);
		this.providerModelScopes = cloneMapValues(snapshot.providerModelScopes, (modelIds) => new Set(modelIds));
		this.loadError = snapshot.loadError;

		this.clearOwnedIntegrations();
		for (const [providerName, config] of this.registeredProviders)
			this.registerProviderIntegrations(providerName, config);
		this.syncedOAuthCredentials = cloneMapValues(snapshot.syncedOAuthCredentials, cloneOptionalCred);
		this.syncedOAuthModifiers = new Map(reloadSnapshotModifiers.get(snapshot) ?? []);
		this.syncedAuthRevision = -1;
		this.syncedOAuthProviders = [];
		if (this.hasUnsyncedOAuthModels()) this.recomputeModels();
		else this.publishModels(cloneModels(snapshot.models), this.syncedOAuthCredentials, this.syncedOAuthModifiers);
	}

	/**
	 * Unregister a previously registered provider.
	 *
	 * Removes the provider from the registry and reloads models from disk so that
	 * built-in models overridden by this provider are restored to their original state.
	 * Also resets dynamic OAuth and API stream registrations before reapplying
	 * remaining dynamic providers.
	 * Has no effect if the provider was never registered.
	 */
	unregisterProvider(providerName: string): void {
		this.unregisterProviders([providerName]);
	}

	/** Remove a provider generation in one refresh so surviving dynamic streams remain registered. */
	unregisterProviders(providerNames: Iterable<string>): void {
		let changed = false;
		for (const providerName of providerNames) {
			changed = this.registeredProviders.delete(providerName) || changed;
		}
		if (changed) this.refresh();
	}

	/**
	 * Merge a provider config with any existing registered config for the same provider.
	 * Defined values in the incoming config override existing ones; undefined values are
	 * preserved from the stored config.
	 */
	private mergeRegisteredProviderConfig(providerName: string, config: ProviderConfigInput): ProviderConfigInput {
		const existing = this.registeredProviders.get(providerName);
		if (!existing) return cloneProviderConfigInput(config);
		const merged = cloneProviderConfigInput(existing);
		for (const k of Object.keys(config) as (keyof ProviderConfigInput)[]) {
			if (config[k] !== undefined) (merged as Record<string, unknown>)[k] = config[k];
		}
		if (config.models === undefined && config.baseUrl !== undefined && merged.models) {
			merged.models = merged.models.map((model) => ({ ...model, baseUrl: config.baseUrl }));
		}
		return cloneProviderConfigInput(merged);
	}

	private validateProviderConfig(providerName: string, config: ProviderConfigInput): void {
		if (config.streamSimple && !config.api) {
			throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
		}

		if (!config.models || config.models.length === 0) return;

		if (!config.baseUrl) throw new Error(`Provider ${providerName}: "baseUrl" is required when defining models.`);
		if (!config.apiKey && !config.oauth) {
			throw new Error(`Provider ${providerName}: "apiKey" or "oauth" is required when defining models.`);
		}

		for (const modelDef of config.models) {
			const api = modelDef.api || config.api;
			if (!api) throw new Error(`Provider ${providerName}, model ${modelDef.id}: no "api" specified.`);
		}
	}

	private clearOwnedIntegrations(): void {
		for (const source of this.integrationSources) {
			unregisterApiProviders(source);
			unregisterOAuthProviders(source);
		}
		this.integrationSources.clear();
		this.oauthIntegrationProviders.clear();
	}

	private registerProviderIntegrations(providerName: string, config: ProviderConfigInput): void {
		const source = `${this.integrationSourcePrefix}${providerName}`;
		if (config.oauth || config.streamSimple) this.integrationSources.add(source);
		// Register OAuth provider if provided
		if (config.oauth) {
			this.oauthIntegrationProviders.add(providerName);
			unregisterOAuthProviders(source);
			// Ensure the OAuth provider ID matches the provider name
			const oauthProvider: OAuthProviderInterface = {
				...config.oauth,
				id: providerName,
			};
			registerOAuthProvider(oauthProvider, source);
		}

		if (config.streamSimple) {
			unregisterApiProviders(source);
			const streamSimple = config.streamSimple;
			registerApiProvider(
				{
					api: config.api!,
					stream: (model, context, options) => streamSimple(model, context, options as SimpleStreamOptions),
					streamSimple,
				},
				source,
			);
		}
	}

	private applyProviderRequestConfig(providerName: string, config: ProviderConfigInput): void {
		this.registerProviderIntegrations(providerName, config);

		this.storeProviderRequestConfig(providerName, config);
		if (config.modelOverrides) {
			for (const [modelId, modelOverride] of Object.entries(config.modelOverrides)) {
				this.storeModelHeaders(providerName, modelId, modelOverride.headers);
			}
		}
		if (config.models && config.models.length > 0) {
			for (const modelDef of config.models) {
				this.storeModelHeaders(providerName, modelDef.id, modelDef.headers);
			}
		}
	}

	private applyRegisteredProviderModels(
		models: Model<Api>[],
		providerName: string,
		config: ProviderConfigInput,
	): Model<Api>[] {
		const modelOverrides = config.modelOverrides ? new Map(Object.entries(config.modelOverrides)) : undefined;
		let nextModels = models;

		if (config.models && config.models.length > 0) {
			// Full replacement: remove existing models for this provider
			nextModels = nextModels.filter((m) => m.provider !== providerName);

			// Parse and add new models
			for (const modelDef of config.models) {
				const api = modelDef.api || config.api;

				const model = {
					id: modelDef.id,
					name: modelDef.name,
					api: api as Api,
					provider: providerName,
					baseUrl: modelDef.baseUrl ?? config.baseUrl!,
					reasoning: modelDef.reasoning,
					defaultThinkingLevel: modelDef.defaultThinkingLevel,
					thinkingLevelMap: modelDef.thinkingLevelMap,
					input: modelDef.input as ("text" | "image")[],
					cost: modelDef.cost,
					...resolveModelLimitsAndToolCalling(modelDef),
					headers: undefined,
					compat: modelDef.compat,
				} as Model<Api>;
				const modelOverride = modelOverrides?.get(model.id);
				nextModels.push(structuredClone(modelOverride ? applyModelOverride(model, modelOverride) : model));
			}
		} else if (config.baseUrl || config.headers || modelOverrides) {
			// Override-only: update concrete existing models. Request headers are resolved per request.
			nextModels = nextModels.map((m) => {
				if (m.provider !== providerName) return m;
				const updated = {
					...m,
					baseUrl: config.baseUrl ?? m.baseUrl,
				};
				const modelOverride = modelOverrides?.get(m.id);
				return structuredClone(modelOverride ? applyModelOverride(updated, modelOverride) : updated);
			});
		}

		return nextModels;
	}
}

const cloneOptionalCred = (cred: OAuthCredential | undefined) => (cred ? structuredClone(cred) : undefined);

function cloneMapValues<K, V>(source: ReadonlyMap<K, V>, clone: (value: V) => V): Map<K, V> {
	return new Map(Array.from(source, ([key, value]) => [key, clone(value)]));
}

function cloneModels(models: readonly Model<Api>[]): Model<Api>[] {
	return models.map((model) => structuredClone(model));
}

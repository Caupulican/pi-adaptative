/** Model registry - manages built-in and custom models and resolves API key/request auth. */

import {
	registerApiProvider,
	registerApiProviderAt,
	snapshotApiProviderPositions,
	unregisterApiProviders,
} from "@caupulican/pi-ai/api-registry";
import { getEnvApiKey, getEnvAuthHeaders } from "@caupulican/pi-ai/env-api-keys";
import { getModels, getProviders, retiredDaybreakModelError } from "@caupulican/pi-ai/models";
import {
	getOAuthProvider,
	type OAuthProviderInterface,
	registerOAuthProvider,
	registerOAuthProviderAt,
	snapshotOAuthProviderPositions,
	unregisterOAuthProviders,
} from "@caupulican/pi-ai/oauth";
import type { Api, KnownProvider, Model, SimpleStreamOptions, StreamOptions } from "@caupulican/pi-ai/types";
import { formatValidationPath } from "@caupulican/pi-ai/validation-path";
import { existsSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { Compile } from "typebox/compile";
import { isDeepStrictEqual } from "util";
import { IndependentObserverSet } from "../../kernel/observer-dispatch.ts";
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "../../kernel/provider-display-names.ts";
import { stripJsonComments } from "../../utils/json.ts";
import { isOfflineModeEnabled } from "../../utils/managed-tool-policy.ts";
import { normalizePath } from "../../utils/paths.ts";
import {
	configuredUsageAccount,
	fenceRecoveredProviderApiKey,
	resolveProviderAccountKey,
} from "../provider-admission/account-key.ts";
import { isCredentialSecretKey } from "../secrets/credential-content-mock.ts";
import type { AuthStatus, AuthStorage, OAuthCredential } from "../storage/auth-storage.ts";
import { getAgentDir } from "../storage/runtime-config.ts";
import {
	clearConfigValueCache,
	getConfigValueEnvVarNames,
	isCommandConfigValue,
	isConfigValueConfigured,
	resolveConfigValue,
	resolveConfigValueOrThrow,
	resolveConfigValueUncached,
} from "../util/resolve-config-value.ts";
import type { ModelCatalogOptions } from "./catalog-reference.ts";
import { CommandCodeCatalog, cachedCommandCodeCatalog, commandCodeCatalogPath } from "./command-code-catalog.ts";
import { modelIdentityKey } from "./model-identity.ts";
import {
	cloneProviderConfigInput,
	type ModelRegistryContract,
	type ModelRegistryReloadSnapshot,
	type ProviderConfigInput,
	type ResolvedRequestAuth,
} from "./model-registry-contract.ts";
import {
	type ModelsConfig,
	ModelsConfigSchema,
	type ProviderOverride,
	type ProviderRequestConfig,
	validateModelProviders,
} from "./models-config-schema.ts";
import {
	applyModelOverride,
	cloneMapValues,
	cloneModels,
	configuredModel,
	mergeCompat,
	mergeRegisteredProviderConfig,
	migrateLegacyRegisterProviderConfigValues,
	ProviderMutationStack,
	type ProviderPositionSnapshot,
	validateProviderConfig,
} from "./provider-mutation-stack.ts";
import { bindRegistryRequestHeaders, hasAuthenticationHeaders, hasUsableRequestAuth } from "./request-auth.ts";
import { applyOAuthModelModifier, RequestModelSnapshots } from "./request-model-snapshots.ts";

let validateModelsConfig: ReturnType<typeof Compile> | undefined;
/** Result of loading custom models from models.json */
interface CustomModelsResult {
	models: Model<Api>[];
	includeHiddenCommandCode?: boolean;
	overrides: Map<string, ProviderOverride>;
	requests?: ReadonlyMap<string, ProviderRequestConfig>;
	headers?: ReadonlyMap<string, Record<string, string>>;
	error: string | undefined;
}
function emptyCustomModelsResult(error?: string): CustomModelsResult {
	return { models: [], overrides: new Map(), error };
}
/** Clear the config value command cache. Exported for testing. */
export const clearApiKeyCache = clearConfigValueCache;
type OAuthModifier = OAuthProviderInterface["modifyModels"];
type ProviderAuthScan = { models: Model<Api>[]; revision: number; results: Map<string, boolean> };
type CatalogBase = {
	config: CustomModelsResult;
	commandCodePath?: string;
	catalogVersion?: string;
	models: Model<Api>[];
};
const reloadSources = new WeakMap<
	ModelRegistryReloadSnapshot,
	{
		modifiers: Map<string, OAuthModifier>;
		base: CatalogBase;
		gens: Map<string, number>;
		pos: Map<string, ProviderPositionSnapshot>;
	}
>();
let nextModelRegistryId = 1;
/**
 * Model registry - loads and manages models, resolves API keys via AuthStorage.
 */
export class ModelRegistry implements ModelRegistryContract {
	private readonly refreshListeners = new IndependentObserverSet<() => void>();
	private readonly integrationSourcePrefix = `model-registry:${nextModelRegistryId++}:`;
	private readonly integrationSources = new Set<string>();
	private readonly oauthIntegrationProviders = new Set<string>();
	private base: CatalogBase;
	private models: Model<Api>[] = [];
	private providerRequestConfigs: Map<string, ProviderRequestConfig> = new Map();
	private modelRequestHeaders: Map<string, Record<string, string>> = new Map();
	private registeredProviders: Map<string, ProviderConfigInput> = new Map();
	private readonly providerTxStack = new ProviderMutationStack();
	private providerGenerations = new Map<string, number>();
	private nextProviderGeneration = 0;
	private providerModelScopes: Map<string, Set<string>> = new Map();
	private syncedOAuthCredentials: Map<string, OAuthCredential | undefined> = new Map();
	private syncedOAuthModifiers: Map<string, OAuthModifier> = new Map();
	private readonly requestModels = new RequestModelSnapshots();
	private readonly nonOAuthRequestCatalogs = new Map<string, Model<Api>[]>();
	private readonly providerCatalogGenerations = new Map<string, number>();
	private readonly recoveredOAuthGuards = new Map<string, NonNullable<SimpleStreamOptions["requestGuard"]>>();
	private syncedAuthRevision = -1;
	private syncedOAuthProviders: readonly OAuthProviderInterface[] = [];
	readonly authStorage: AuthStorage;
	private readonly modelsJsonPath: string | undefined;
	private readonly agentDir: string | undefined;
	private readonly catalog: CommandCodeCatalog;
	private constructor(authStorage: AuthStorage, modelsJsonPath: string | undefined) {
		this.authStorage = authStorage;
		this.modelsJsonPath = modelsJsonPath ? normalizePath(modelsJsonPath) : undefined;
		this.agentDir = this.modelsJsonPath && dirname(this.modelsJsonPath);
		this.catalog = new CommandCodeCatalog(this.agentDir, authStorage, (catalog) => {
			const path = this.commandCodePath;
			if (!path || this.base.catalogVersion === catalog.version) return;
			const base = this.loadBaseModels(path, this.base.config, catalog);
			this.publishModels(this.computeModels(this.registeredProviders, undefined, base));
			this.notifyRefresh();
		});
		this.base = this.loadBaseModels(this.commandCodePath);
		this.recomputeModels();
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
		const savedPositions = new Map<string, ProviderPositionSnapshot>();
		for (const name of this.registeredProviders.keys())
			savedPositions.set(name, this.snapshotProviderPositions(name));
		this.clearOwnedIntegrations();
		const minPos = (snap?: ProviderPositionSnapshot): number => {
			const vals = snap ? [...snap.apiPositions.values(), ...snap.oauthPositions.values()] : [];
			return vals.length > 0 ? Math.min(...vals) : Number.POSITIVE_INFINITY;
		};
		const ordered = [...this.registeredProviders.entries()].sort(
			([a], [b]) => minPos(savedPositions.get(a)) - minPos(savedPositions.get(b)),
		);
		for (const [providerName, config] of ordered)
			this.registerProviderIntegrations(providerName, config, savedPositions.get(providerName));
		this.rebuildRequestConfigsAndModels();
	}
	private notifyRefresh(): void {
		this.refreshListeners.notify(
			(listener) => listener(),
			() => process.stderr.write("Model registry refresh observer failed.\n"),
		);
	}
	/**
	 * Get any error from loading models.json (undefined if no error).
	 */
	getError(): string | undefined {
		return this.base.config.error;
	}
	watchModelCatalog() {
		return this.catalog.watch();
	}
	refreshModelCatalog(reason: "session" | "lookup"): Promise<void> {
		return this.catalog.refresh(reason);
	}
	/** Only an explicit picker reloads local definitions and provider registrations. */
	async refreshForDiscovery(): Promise<void> {
		await Promise.all([
			this.catalog.refresh(),
			isOfflineModeEnabled() ? undefined : this.authStorage.refreshOAuthModelCatalogs(),
		]);
		this.refresh();
	}
	private get commandCodePath(): string | undefined {
		return commandCodeCatalogPath(this.agentDir, this.authStorage);
	}
	private modifierCredential(provider: string): OAuthCredential | undefined {
		// A runtime key must never inherit a subscription endpoint or an account-only model.
		if ((provider === "command-code" || provider === "xai") && this.authStorage.getRuntimeApiKey(provider))
			return undefined;
		const cred = this.authStorage.get(provider);
		return cred?.type === "oauth" ? cred : undefined;
	}
	private computeModels(
		registeredProviders: ReadonlyMap<string, ProviderConfigInput>,
		withoutOAuthProvider?: string,
		source = this.base,
	) {
		// Reapply the original local configuration when access changes, even during provider registration.
		const path = withoutOAuthProvider === "command-code" ? undefined : this.commandCodePath;
		const base = source.commandCodePath === path ? source : this.loadBaseModels(path, source.config);
		let models = base.models.slice();
		const synced = new Map<string, OAuthCredential | undefined>();
		const modifiers = new Map<string, OAuthModifier>();
		const syncOAuth = (id: string, oauthProvider: Pick<OAuthProviderInterface, "modifyModels">) => {
			const clonedCred = cloneOptionalCred(this.modifierCredential(id));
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
		models = models.filter((model) => !retiredDaybreakModelError(model.provider, model.id));
		return { base, models, synced, modifiers };
	}
	private recomputeModels(): void {
		this.publishModels(this.computeModels(this.registeredProviders));
	}
	private publishModels({ base, models, synced, modifiers }: ReturnType<ModelRegistry["computeModels"]>): void {
		const previous = Map.groupBy(this.models, (model) => model.provider);
		const next = Map.groupBy(models, (model) => model.provider);
		for (const p of new Set([...previous.keys(), ...next.keys()])) {
			if (!isDeepStrictEqual(previous.get(p), next.get(p)))
				this.providerCatalogGenerations.set(p, (this.providerCatalogGenerations.get(p) ?? 0) + 1);
		}
		this.base = base;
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
		const oauthCred = this.modifierCredential(providerId);
		if (!this.syncedOAuthCredentials.has(providerId)) return oauthCred !== undefined;
		if (!isDeepStrictEqual(this.syncedOAuthCredentials.get(providerId), oauthCred)) return true;
		return oauthCred !== undefined && this.syncedOAuthModifiers.get(providerId) !== modifyModels;
	}
	private hasUnsyncedOAuthModels(): boolean {
		// Expiry need not change the credential revision. No file or network access on this path.
		if (this.base.commandCodePath !== this.commandCodePath) return true;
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
	/** Public metadata precedes provider overrides, per-model overrides, then explicit custom models. */
	private loadBaseModels(
		commandCodePath: string | undefined,
		config = this.modelsJsonPath ? this.loadCustomModels(this.modelsJsonPath) : emptyCustomModelsResult(),
		discovered = cachedCommandCodeCatalog(commandCodePath),
	): CatalogBase {
		const merged = getProviders().flatMap((provider) => {
			const models =
				provider === "command-code" && discovered
					? discovered.models.filter((model) => !model.catalogHidden || config.includeHiddenCommandCode)
					: getModels(provider);
			const providerOverride = config.overrides.get(provider);
			return models.map((base) => {
				const model =
					providerOverride?.baseUrl || providerOverride?.compat
						? {
								...base,
								baseUrl: providerOverride.baseUrl ?? base.baseUrl,
								compat: mergeCompat(base.compat, providerOverride.compat),
							}
						: base;
				const override = providerOverride?.modelOverrides?.get(base.id);
				return override ? applyModelOverride(model, override) : model;
			});
		});
		for (const customModel of config.models) {
			const existingIndex = merged.findIndex((m) => m.provider === customModel.provider && m.id === customModel.id);
			if (existingIndex >= 0) merged[existingIndex] = customModel;
			else merged.push(customModel);
		}
		return { config, commandCodePath, catalogVersion: discovered?.version, models: merged };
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
			validateModelProviders(config, new Set(getProviders()));
			const overrides = new Map<string, ProviderOverride>();
			const models: Model<Api>[] = [];
			for (const [provider, definition] of Object.entries(config.providers)) {
				const { baseUrl, compat } = definition;
				overrides.set(provider, {
					baseUrl,
					compat,
					modelOverrides: this.storeProviderRequestConfig(provider, definition),
				});
				if (!definition.models?.length) continue;
				const defaults = getModels(provider as KnownProvider)[0];
				for (const model of definition.models) {
					const api = model.api ?? definition.api ?? defaults?.api;
					const url = model.baseUrl ?? baseUrl ?? defaults?.baseUrl;
					if (!api || !url) continue;
					this.storeModelHeaders(provider, model.id, model.headers);
					const configured = configuredModel(
						provider,
						{
							...model,
							name: model.name ?? model.id,
							reasoning: model.reasoning ?? false,
							input: model.input ?? ["text"],
							cost: model.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							compat: mergeCompat(compat, model.compat),
						},
						api,
						url,
					);
					if (!model.cost) configured.costDefaulted = true;
					configured.samplingParams = model.samplingParams;
					models.push(configured);
				}
			}
			const includeHiddenCommandCode = config.providers["command-code"]?.includeHiddenModels;
			return {
				models,
				includeHiddenCommandCode,
				overrides,
				error: undefined,
				requests: new Map(this.providerRequestConfigs),
				headers: new Map(this.modelRequestHeaders),
			};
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
	private startAuthScan(): ProviderAuthScan {
		return { models: this.models, revision: this.authStorage.changeRevision, results: new Map() };
	}
	/** Automatic callers see public choices. Only find() resolves System One judges by ID. */
	getAll(options?: ModelCatalogOptions): Model<Api>[] {
		this.syncOAuthModels();
		return this.requestModels.conversationalModels(this.models, options);
	}
	/** Share stable auth checks within one listing. Scope and headers belong to each model. */
	getAvailable(options?: ModelCatalogOptions): Model<Api>[] {
		this.syncOAuthModels();
		return this.availableModels(this.models, options);
	}
	private availableModels(models: Model<Api>[], options?: ModelCatalogOptions, keyProvider?: string): Model<Api>[] {
		const scan = this.startAuthScan();
		return this.requestModels.conversationalModels(models, options, (model) =>
			this.hasScopedAuth(model, scan, keyProvider),
		);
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
		this.writeProviderModelScope(provider, modelIds);
	}
	setProviderModelScopeInTransaction(provider: string, modelIds: Iterable<string> | undefined, token: symbol): void {
		this.writeProviderModelScope(provider, modelIds, token);
	}
	private writeProviderModelScope(provider: string, modelIds: Iterable<string> | undefined, token?: symbol): void {
		const prior = this.providerModelScopes.get(provider);
		const next = modelIds === undefined ? undefined : new Set([...modelIds].map((id) => id.trim()).filter(Boolean));
		if (next === undefined) this.providerModelScopes.delete(provider);
		else this.providerModelScopes.set(provider, next);
		this.providerTxStack.recordScope(provider, prior, next, token);
	}
	getProviderModelScope(provider: string): string[] | undefined {
		const scope = this.providerModelScopes.get(provider);
		return scope ? [...scope] : undefined;
	}
	/** Find by canonical ID, provider-declared alias, or a unique renamed `:free` variant. */
	find(provider: string, modelId: string): Model<Api> | undefined {
		this.syncOAuthModels();
		return this.requestModels.find(this.models, provider, modelId);
	}
	/** Retired IDs cannot become aliases. An SDK caller's own definition keeps its route. */
	resolveSelectionModel(model: Model<Api>): Model<Api> | undefined {
		this.syncOAuthModels();
		return this.requestModels.currentSelection(this.models, model);
	}
	/** Whether the provider's verified model scope, when one is set, offers this model. */
	isModelInProviderScope(model: Model<Api>): boolean {
		const scope = this.providerModelScopes.get(model.provider);
		return !scope || scope.has(model.id);
	}
	hasConfiguredAuth(model: Model<Api>): boolean {
		return this.hasScopedAuth(model);
	}
	private hasScopedAuth(model: Model<Api>, scan?: ProviderAuthScan, keyProvider?: string): boolean {
		if (!this.isModelInProviderScope(model)) return false;
		return model.provider === keyProvider || model.provider === "llama-cpp" || this.hasCredential(model, scan);
	}
	private hasCredential(model: Model<Api>, scan?: ProviderAuthScan): boolean {
		const { provider } = model;
		const reuse =
			scan && scan.models === this.models && this.authStorage.canReuseAuthCheck?.(provider, scan.revision);
		let configured = reuse ? scan.results.get(provider) : undefined;
		if (configured === undefined) {
			const key = this.providerRequestConfigs.get(provider)?.apiKey;
			configured = this.authStorage.hasAuth(provider);
			// A saved login owns the request until it is removed or explicitly overridden.
			if (!configured && this.authStorage.get(provider)?.type === "oauth") return false;
			if (!configured && key !== undefined) configured = isConfigValueConfigured(key);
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
	private storeProviderRequestConfig(
		provider: string,
		{
			apiKey,
			headers,
			authHeader,
			modelOverrides,
		}: ProviderRequestConfig & Pick<ProviderConfigInput, "modelOverrides">,
	) {
		if (apiKey || headers || authHeader) this.providerRequestConfigs.set(provider, { apiKey, headers, authHeader });
		if (!modelOverrides) return;
		const overrides = new Map(Object.entries(modelOverrides));
		for (const [id, override] of overrides) this.storeModelHeaders(provider, id, override.headers);
		return overrides;
	}
	private storeModelHeaders(providerName: string, modelId: string, headers?: Record<string, string>): void {
		const key = modelIdentityKey(providerName, modelId);
		if (!headers || Object.keys(headers).length === 0) {
			this.modelRequestHeaders.delete(key);
			return;
		}
		this.modelRequestHeaders.set(key, headers);
	}
	private catalogWithoutOAuth(provider: string): Model<Api>[] {
		let catalog = this.nonOAuthRequestCatalogs.get(provider);
		if (!catalog) {
			catalog = this.computeModels(this.registeredProviders, provider).models;
			this.nonOAuthRequestCatalogs.set(provider, catalog);
		}
		return catalog;
	}
	/** Resolve explicit CLI choices without binding a key or applying this provider's saved login. */
	runtimeKeyModelSource(provider: string) {
		const catalog = () => {
			this.syncOAuthModels();
			return this.catalogWithoutOAuth(provider);
		};
		return {
			getAll: (options?: ModelCatalogOptions) => this.requestModels.conversationalModels(catalog(), options),
			getAvailable: (options?: ModelCatalogOptions) => this.availableModels(catalog(), options, provider),
			find: (name: string, id: string) => this.requestModels.find(catalog(), name, id),
			hasConfiguredAuth: (model: Model<Api>) => this.hasScopedAuth(model, undefined, provider),
			isModelInProviderScope: (model: Model<Api>) => this.isModelInProviderScope(model),
			getError: () => this.getError(),
		};
	}
	/** Validate against the key catalog again at binding, including changes since discovery. */
	resolveRuntimeKeyModel(model: Model<Api>): Model<Api> {
		const current = this.runtimeKeyModelSource(model.provider).find(model.provider, model.id);
		if (!current || current.id !== model.id || !this.isModelInProviderScope(current))
			throw new Error(`Model ${model.provider}/${model.id} is unavailable for this key`);
		return this.requestModels.resolve(current, this.catalogWithoutOAuth(model.provider), undefined, undefined);
	}
	/** Get API key and request headers for a model. */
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
			const catalog =
				runtimeOverride && credential?.type === "oauth" ? this.catalogWithoutOAuth(model.provider) : this.models;
			const requestModel = this.requestModels.resolve(model, catalog, oauthProvider, oauthCredential);
			const headersFor = (id: string) => this.modelRequestHeaders.get(modelIdentityKey(model.provider, id));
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
						(oauthCredential !== undefined &&
							(Date.now() >= oauthCredential.expires ||
								oauthProvider !== getOAuthProvider(model.provider) ||
								!this.authStorage.hasAuth(model.provider)))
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
		return (
			registeredProvider?.name ??
			registeredProvider?.oauth?.name ??
			getOAuthProvider(provider)?.name ??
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
		return this.isUsingOAuth(model) && getOAuthProvider(model.provider)?.isSubscription === true;
	}
	/** Dynamically register/override models, endpoints, or OAuth providers. */
	registerProvider(providerName: string, config: ProviderConfigInput): void {
		this.writeProvider(providerName, config);
	}
	/** Dynamically register/override a provider within a rollbackable transaction. */
	registerProviderInTransaction(providerName: string, config: ProviderConfigInput, token: symbol): void {
		this.writeProvider(providerName, config, token);
	}
	private writeProvider(providerName: string, config: ProviderConfigInput, token?: symbol): void {
		const migratedConfig = migrateLegacyRegisterProviderConfigValues(providerName, config);
		validateProviderConfig(providerName, migratedConfig);
		const existing = this.registeredProviders.get(providerName);
		const mergedConfig = mergeRegisteredProviderConfig(existing, migratedConfig);
		const nextRegisteredProviders = new Map(this.registeredProviders);
		nextRegisteredProviders.set(providerName, mergedConfig);
		const computed = this.computeModels(nextRegisteredProviders);
		const existingPositions = existing ? this.snapshotProviderPositions(providerName) : undefined;
		const track = Boolean(token) || this.providerTxStack.hasOpenTransactions(providerName);
		const priorPositions = track ? (existingPositions ?? this.snapshotProviderPositions(providerName)) : undefined;
		const keepApi =
			existingPositions &&
			migratedConfig.streamSimple === undefined &&
			existing?.streamSimple !== undefined &&
			mergedConfig.api === existing.api;
		const keepOAuth = existingPositions && migratedConfig.oauth === undefined && existing?.oauth !== undefined;
		const preservedPositions = existingPositions
			? {
					apiPositions: keepApi ? existingPositions.apiPositions : new Map(),
					oauthPositions: keepOAuth ? existingPositions.oauthPositions : new Map(),
				}
			: undefined;
		if (existing) {
			// Reapply the whole registration over disk, including headers a replacement no longer supplies.
			const { requests, headers } = computed.base.config;
			const local = requests?.get(providerName);
			if (local) this.providerRequestConfigs.set(providerName, local);
			else this.providerRequestConfigs.delete(providerName);
			const restore = (id: string) =>
				this.storeModelHeaders(providerName, id, headers?.get(modelIdentityKey(providerName, id)));
			for (const { id } of existing.models ?? []) restore(id);
			for (const id of Object.keys(existing.modelOverrides ?? {})) restore(id);
		}
		this.applyProviderRequestConfig(providerName, mergedConfig, preservedPositions);
		this.registeredProviders = nextRegisteredProviders;
		const priorGen = this.getProviderGeneration(providerName);
		const appliedGen = this.bumpProviderGeneration(providerName);
		if (priorPositions)
			this.providerTxStack.recordWrite(providerName, token, {
				priorPositions,
				appliedPositions: this.snapshotProviderPositions(providerName),
				priorConfig: existing,
				rawConfig: migratedConfig,
				priorGen,
				appliedGen,
			});
		else this.providerTxStack.clearProvider(providerName);
		this.publishModels(computed);
	}
	/** Capture all mutable registry state before a runtime generation is rebuilt. */
	createReloadSnapshot(): ModelRegistryReloadSnapshot {
		const snapshot: ModelRegistryReloadSnapshot = {
			baseModels: cloneModels(this.base.models),
			models: cloneModels(this.models),
			providerRequestConfigs: cloneMapValues(this.providerRequestConfigs, (c) => ({ ...c })),
			modelRequestHeaders: cloneMapValues(this.modelRequestHeaders, (h) => ({ ...h })),
			registeredProviders: cloneMapValues(this.registeredProviders, cloneProviderConfigInput),
			providerModelScopes: cloneMapValues(this.providerModelScopes, (ids) => new Set(ids)),
			syncedOAuthCredentials: cloneMapValues(this.syncedOAuthCredentials, cloneOptionalCred),
			loadError: this.base.config.error,
		};
		const pos = new Map<string, ProviderPositionSnapshot>();
		for (const n of this.registeredProviders.keys()) pos.set(n, this.snapshotProviderPositions(n));
		const gens = new Map(this.providerGenerations);
		reloadSources.set(snapshot, { modifiers: new Map(this.syncedOAuthModifiers), base: this.base, gens, pos });
		return snapshot;
	}
	/** Restore a captured generation, including global API/OAuth registrations. */
	restoreReloadSnapshot(snapshot: ModelRegistryReloadSnapshot): void {
		this.providerRequestConfigs = cloneMapValues(snapshot.providerRequestConfigs, (c) => ({ ...c }));
		this.modelRequestHeaders = cloneMapValues(snapshot.modelRequestHeaders, (h) => ({ ...h }));
		this.registeredProviders = cloneMapValues(snapshot.registeredProviders, cloneProviderConfigInput);
		this.providerModelScopes = cloneMapValues(snapshot.providerModelScopes, (ids) => new Set(ids));
		this.clearOwnedIntegrations();
		this.providerTxStack.clear();
		const restored = reloadSources.get(snapshot);
		for (const [n, g] of restored?.gens ?? []) {
			this.providerGenerations.set(n, g);
			if (g > this.nextProviderGeneration) this.nextProviderGeneration = g;
		}
		for (const [n, cfg] of this.registeredProviders) this.registerProviderIntegrations(n, cfg, restored?.pos.get(n));
		this.syncedOAuthCredentials = cloneMapValues(snapshot.syncedOAuthCredentials, cloneOptionalCred);
		// Roll back local registrations without reverting a concurrently refreshed catalog.
		const reuse = restored && restored.base.catalogVersion === this.base.catalogVersion;
		const load = () => this.loadBaseModels(this.commandCodePath, restored?.base.config ?? this.base.config);
		this.base = reuse ? { ...restored.base, models: cloneModels(snapshot.baseModels) } : load();
		this.syncedOAuthModifiers = new Map(restored?.modifiers);
		this.syncedAuthRevision = -1;
		this.syncedOAuthProviders = [];
		if (!reuse || this.hasUnsyncedOAuthModels()) this.recomputeModels();
		else {
			const { syncedOAuthCredentials: synced, syncedOAuthModifiers: modifiers } = this;
			this.publishModels({ base: this.base, models: cloneModels(snapshot.models), synced, modifiers });
		}
	}
	/** Restore original models and keep the remaining API and OAuth registrations. */
	unregisterProvider(providerName: string): void {
		this.unregisterProviders([providerName]);
	}
	getProviderGeneration(providerName: string): number {
		return this.providerGenerations.get(providerName) ?? 0;
	}
	getRegisteredProviderConfig(providerName: string): ProviderConfigInput | undefined {
		const config = this.registeredProviders.get(providerName);
		return config ? cloneProviderConfigInput(config) : undefined;
	}
	private bumpProviderGeneration(providerName: string): number {
		const gen = ++this.nextProviderGeneration;
		this.providerGenerations.set(providerName, gen);
		return gen;
	}
	private rebuildRequestConfigsAndModels(): void {
		this.providerRequestConfigs.clear();
		this.modelRequestHeaders.clear();
		this.base = this.loadBaseModels(this.commandCodePath);
		for (const [providerName, config] of this.registeredProviders.entries()) {
			this.storeProviderRequestConfig(providerName, config);
			for (const { id, headers } of config.models ?? []) this.storeModelHeaders(providerName, id, headers);
		}
		this.recomputeModels();
		this.notifyRefresh();
	}
	beginProviderTransaction(): symbol {
		return this.providerTxStack.begin();
	}
	commitProviderTransaction(token: symbol): void {
		this.providerTxStack.commit(token);
	}
	/** Remove a provider generation without re-registering untouched providers' global handlers. */
	unregisterProviders(providerNames: Iterable<string>): void {
		let changed = false;
		for (const providerName of providerNames) {
			const existing = this.registeredProviders.get(providerName);
			if (!existing) continue;
			const positions = this.providerTxStack.hasOpenTransactions(providerName)
				? this.snapshotProviderPositions(providerName)
				: undefined;
			const priorGen = this.getProviderGeneration(providerName);
			this.registeredProviders.delete(providerName);
			this.unregisterProviderIntegrations(providerName);
			const appliedGen = this.bumpProviderGeneration(providerName);
			if (positions)
				this.providerTxStack.recordWrite(providerName, undefined, {
					priorPositions: positions,
					priorConfig: existing,
					rawConfig: undefined,
					priorGen,
					appliedGen,
				});
			else this.providerTxStack.clearProvider(providerName);
			changed = true;
		}
		if (changed) this.rebuildRequestConfigsAndModels();
	}
	/** Remove only providers whose generation still matches the captured retiring owner. */
	unregisterProvidersIfGenerationMatches(
		entries: ReadonlyArray<{ name: string; generation: number }>,
		token?: symbol,
	): string[] {
		// Phase 1: snapshot every eligible retiring provider against the stable pre-removal order.
		const eligible: Array<{
			name: string;
			existing: ProviderConfigInput;
			priorGen: number;
			positions: ProviderPositionSnapshot | undefined;
		}> = [];
		const seen = new Set<string>();
		for (const { name, generation } of entries) {
			if (seen.has(name) || this.getProviderGeneration(name) !== generation) continue;
			const existing = this.registeredProviders.get(name);
			if (!existing) continue;
			seen.add(name);
			const track = Boolean(token) || this.providerTxStack.hasOpenTransactions(name);
			eligible.push({
				name,
				existing,
				priorGen: generation,
				positions: track ? this.snapshotProviderPositions(name) : undefined,
			});
		}
		// Phase 2: record and remove all eligible providers after every snapshot is captured.
		const removed: string[] = [];
		for (const { name, existing, priorGen, positions } of eligible) {
			this.registeredProviders.delete(name);
			this.unregisterProviderIntegrations(name);
			const appliedGen = this.bumpProviderGeneration(name);
			if (positions)
				this.providerTxStack.recordWrite(name, token, {
					priorPositions: positions,
					priorConfig: existing,
					rawConfig: undefined,
					priorGen,
					appliedGen,
				});
			else this.providerTxStack.clearProvider(name);
			removed.push(name);
		}
		if (removed.length > 0) this.rebuildRequestConfigsAndModels();
		return removed;
	}
	/** Undo one transaction's writes without resurrecting abandoned predecessors or changing global order. */
	rollbackProviderTransaction(token: symbol): void {
		const { providers: restores, scopes } = this.providerTxStack.rollback(token);
		for (const { name, scope } of scopes)
			if (scope === undefined) this.providerModelScopes.delete(name);
			else this.providerModelScopes.set(name, scope);
		if (restores.length === 0) return;
		for (const { name, restore, keepLiveApi, keepLiveOAuth } of restores) {
			const current = this.registeredProviders.get(name);
			const livePositions = current && restore.config ? this.snapshotProviderPositions(name) : undefined;
			const apiPositions = keepLiveApi && livePositions ? livePositions.apiPositions : restore.apiPositions;
			const oauthPositions = keepLiveOAuth && livePositions ? livePositions.oauthPositions : restore.oauthPositions;
			this.applyRestoredProvider(name, restore.config, { apiPositions, oauthPositions }, restore.generation);
		}
		this.rebuildRequestConfigsAndModels();
	}
	/** Undo only provider writes whose generation still belongs to the failed activation. */
	rollbackProviderMutations(
		mutations: ReadonlyMap<string, { prior: ProviderConfigInput | undefined; appliedGen: number }>,
	): void {
		let changed = false;
		for (const [name, { prior, appliedGen }] of mutations) {
			if (this.getProviderGeneration(name) !== appliedGen) continue;
			this.providerTxStack.clearProvider(name);
			this.applyRestoredProvider(name, prior);
			changed = true;
		}
		if (changed) this.rebuildRequestConfigsAndModels();
	}
	private applyRestoredProvider(
		name: string,
		config: ProviderConfigInput | undefined,
		positions?: ProviderPositionSnapshot,
		restoredGeneration?: number,
	): void {
		this.unregisterProviderIntegrations(name);
		if (config === undefined) this.registeredProviders.delete(name);
		else {
			const cloned = cloneProviderConfigInput(config);
			this.registeredProviders.set(name, cloned);
			this.registerProviderIntegrations(name, cloned, positions);
		}
		if (restoredGeneration !== undefined) {
			if (restoredGeneration === 0) this.providerGenerations.delete(name);
			else this.providerGenerations.set(name, restoredGeneration);
		} else this.bumpProviderGeneration(name);
	}
	private snapshotProviderPositions(providerName: string): ProviderPositionSnapshot {
		const source = `${this.integrationSourcePrefix}${providerName}`;
		return {
			apiPositions: snapshotApiProviderPositions(source),
			oauthPositions: snapshotOAuthProviderPositions(source),
		};
	}
	private unregisterProviderIntegrations(providerName: string): void {
		const source = `${this.integrationSourcePrefix}${providerName}`;
		unregisterApiProviders(source);
		unregisterOAuthProviders(source);
		this.integrationSources.delete(source);
		this.oauthIntegrationProviders.delete(providerName);
	}
	private clearOwnedIntegrations(): void {
		for (const source of this.integrationSources) {
			unregisterApiProviders(source);
			unregisterOAuthProviders(source);
		}
		this.integrationSources.clear();
		this.oauthIntegrationProviders.clear();
	}
	private registerProviderIntegrations(
		providerName: string,
		config: ProviderConfigInput,
		positions?: ProviderPositionSnapshot,
	): void {
		const source = `${this.integrationSourcePrefix}${providerName}`;
		if (config.oauth || config.streamSimple) this.integrationSources.add(source);
		// Register OAuth provider if provided
		if (config.oauth) {
			this.oauthIntegrationProviders.add(providerName);
			if (positions && positions.oauthPositions.size > 0)
				registerOAuthProviderAt({ ...config.oauth, id: providerName }, source, positions.oauthPositions);
			else {
				unregisterOAuthProviders(source);
				registerOAuthProvider({ ...config.oauth, id: providerName }, source);
			}
		}
		if (config.streamSimple) {
			const streamSimple = config.streamSimple;
			const provider = {
				api: config.api!,
				stream: (model: Model<Api>, context: Parameters<typeof streamSimple>[1], options?: StreamOptions) =>
					streamSimple(model, context, options as SimpleStreamOptions),
				streamSimple,
			};
			if (positions && positions.apiPositions.size > 0)
				registerApiProviderAt(provider, source, positions.apiPositions);
			else {
				unregisterApiProviders(source);
				registerApiProvider(provider, source);
			}
		}
	}
	private applyProviderRequestConfig(
		providerName: string,
		config: ProviderConfigInput,
		positions?: ProviderPositionSnapshot,
	): void {
		this.registerProviderIntegrations(providerName, config, positions);
		this.storeProviderRequestConfig(providerName, config);
		for (const { id, headers } of config.models ?? []) this.storeModelHeaders(providerName, id, headers);
	}
	private applyRegisteredProviderModels(
		models: Model<Api>[],
		providerName: string,
		config: ProviderConfigInput,
	): Model<Api>[] {
		const overrides = config.modelOverrides;
		const project = (model: Model<Api>) => {
			const override = overrides && Object.hasOwn(overrides, model.id) && overrides[model.id];
			return structuredClone(override ? applyModelOverride(model, override) : model);
		};
		if (!config.models?.length) {
			if (!config.baseUrl && !config.headers && !overrides) return models;
			return models.map((m) =>
				m.provider === providerName ? project({ ...m, baseUrl: config.baseUrl ?? m.baseUrl }) : m,
			);
		}
		const next = models.filter((m) => m.provider !== providerName);
		for (const def of config.models) {
			const model = configuredModel(providerName, def, def.api || config.api!, def.baseUrl ?? config.baseUrl!);
			next.push(project(model));
		}
		return next;
	}
}
const cloneOptionalCred = (cred: OAuthCredential | undefined) => (cred ? structuredClone(cred) : undefined);

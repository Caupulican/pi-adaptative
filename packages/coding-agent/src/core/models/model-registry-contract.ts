import type { OAuthProviderInterface } from "@caupulican/pi-ai/oauth";
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@caupulican/pi-ai/types";
import type { AuthStatus, AuthStorage, OAuthCredential } from "../storage/auth-storage.ts";
import type { ModelResolverModelSource } from "./model-resolver.ts";
import type { ModelOverride, ProviderRequestConfig } from "./models-config-schema.ts";
import type { RequestAuth } from "./request-auth.ts";

export type ResolvedRequestAuth =
	| ({ ok: true; model: Model<Api>; providerAccountKey: string } & RequestAuth)
	| {
			ok: false;
			error: string;
	  };

/**
 * Input type for registerProvider API.
 */
export interface ProviderConfigInput {
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: Api;
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	headers?: Record<string, string>;
	authHeader?: boolean;
	/** OAuth provider for /login support */
	oauth?: Omit<OAuthProviderInterface, "id">;
	models?: Array<{
		id: string;
		name: string;
		api?: Api;
		baseUrl?: string;
		reasoning: boolean;
		defaultThinkingLevel?: Model<Api>["defaultThinkingLevel"];
		thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
		input: ("text" | "image")[];
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		contextWindow?: number;
		textToolCallProtocol?: boolean;
		maxTokens?: number;
		headers?: Record<string, string>;
		compat?: Model<Api>["compat"];
	}>;
	modelOverrides?: Record<string, ModelOverride>;
}

export interface ModelRegistryReloadSnapshot {
	baseModels: Model<Api>[];
	models: Model<Api>[];
	providerRequestConfigs: Map<string, ProviderRequestConfig>;
	modelRequestHeaders: Map<string, Record<string, string>>;
	registeredProviders: Map<string, ProviderConfigInput>;
	providerModelScopes: Map<string, Set<string>>;
	syncedOAuthCredentials: Map<string, OAuthCredential | undefined>;
	loadError: string | undefined;
}

/**
 * The model registry as the extension API and other contracts see it. `ModelRegistry` implements
 * this interface; host-only reload snapshot and transaction methods stay on the concrete class.
 */
export interface ModelRegistryContract extends ModelResolverModelSource {
	readonly authStorage: AuthStorage;
	refresh(): void;
	refreshForDiscovery(): Promise<void>;
	watchModelCatalog?(): () => Promise<void>;
	refreshModelCatalog?(reason: "session" | "lookup"): Promise<void>;
	runtimeKeyModelSource(provider: string): ModelResolverModelSource & { getError(): string | undefined };
	resolveRuntimeKeyModel(model: Model<Api>): Model<Api>;
	resolveSelectionModel(model: Model<Api>): Model<Api> | undefined;
	subscribeRefresh?(listener: () => void): () => void;
	getError(): string | undefined;
	getKnownCredentialValues(): string[];
	setProviderModelScope(provider: string, modelIds: Iterable<string> | undefined): void;
	getProviderModelScope(provider: string): string[] | undefined;
	getAuthenticatedProviders(): string[];
	canUseResolvedRequestAuth(
		model: Model<Api>,
		auth: ResolvedRequestAuth,
	): auth is Extract<ResolvedRequestAuth, { ok: true }>;
	getApiKeyAndHeaders(model: Model<Api>, options?: { accountListing?: boolean }): Promise<ResolvedRequestAuth>;
	recoverRejectedOAuthApiKey(
		model: Model<Api>,
		rejectedApiKey: string,
		expectedAccountKey?: string,
	): Promise<string | undefined>;
	getProviderAuthStatus(provider: string): AuthStatus;
	getProviderDisplayName(provider: string): string;
	getApiKeyForProvider(provider: string): Promise<string | undefined>;
	isUsingOAuth(model: Model<Api>): boolean;
	isUsingSubscription(model: Model<Api>): boolean;
	registerProvider(providerName: string, config: ProviderConfigInput): void;
	unregisterProvider(providerName: string): void;
	unregisterProviders(providerNames: Iterable<string>): void;
}

export function createBoundModelRegistryView(
	registry: ModelRegistryContract,
	assertActive: () => void,
	writers: Pick<
		ModelRegistryContract,
		"registerProvider" | "unregisterProvider" | "unregisterProviders" | "setProviderModelScope"
	>,
): ModelRegistryContract {
	const wrap =
		<T extends object, A extends unknown[], R>(target: T, fn: (this: T, ...args: A) => R) =>
		(...args: A): R => {
			assertActive();
			return fn.apply(target, args);
		};
	const view: ModelRegistryContract = {
		find: wrap(registry, registry.find),
		getAll: wrap(registry, registry.getAll),
		getAvailable: wrap(registry, registry.getAvailable),
		hasConfiguredAuth: wrap(registry, registry.hasConfiguredAuth),
		...(registry.isModelInProviderScope
			? { isModelInProviderScope: wrap(registry, registry.isModelInProviderScope) }
			: {}),
		get authStorage() {
			assertActive();
			return registry.authStorage;
		},
		refresh: wrap(registry, registry.refresh),
		refreshForDiscovery: wrap(registry, registry.refreshForDiscovery),
		...(registry.watchModelCatalog ? { watchModelCatalog: wrap(registry, registry.watchModelCatalog) } : {}),
		...(registry.refreshModelCatalog ? { refreshModelCatalog: wrap(registry, registry.refreshModelCatalog) } : {}),
		...(registry.subscribeRefresh ? { subscribeRefresh: wrap(registry, registry.subscribeRefresh) } : {}),
		runtimeKeyModelSource: (provider) => {
			assertActive();
			const source = registry.runtimeKeyModelSource(provider);
			const wrapped: ReturnType<ModelRegistryContract["runtimeKeyModelSource"]> = {
				find: wrap(source, source.find),
				getAll: wrap(source, source.getAll),
				getAvailable: wrap(source, source.getAvailable),
				hasConfiguredAuth: wrap(source, source.hasConfiguredAuth),
				...(source.isModelInProviderScope
					? { isModelInProviderScope: wrap(source, source.isModelInProviderScope) }
					: {}),
				getError: wrap(source, source.getError),
			};
			return Object.freeze(wrapped);
		},
		resolveRuntimeKeyModel: wrap(registry, registry.resolveRuntimeKeyModel),
		resolveSelectionModel: wrap(registry, registry.resolveSelectionModel),
		getError: wrap(registry, registry.getError),
		getKnownCredentialValues: wrap(registry, registry.getKnownCredentialValues),
		setProviderModelScope: wrap(writers, writers.setProviderModelScope),
		getProviderModelScope: wrap(registry, registry.getProviderModelScope),
		getAuthenticatedProviders: wrap(registry, registry.getAuthenticatedProviders),
		canUseResolvedRequestAuth: (model, auth): auth is Extract<ResolvedRequestAuth, { ok: true }> => {
			assertActive();
			return registry.canUseResolvedRequestAuth(model, auth);
		},
		getApiKeyAndHeaders: wrap(registry, registry.getApiKeyAndHeaders),
		recoverRejectedOAuthApiKey: wrap(registry, registry.recoverRejectedOAuthApiKey),
		getProviderAuthStatus: wrap(registry, registry.getProviderAuthStatus),
		getProviderDisplayName: wrap(registry, registry.getProviderDisplayName),
		getApiKeyForProvider: wrap(registry, registry.getApiKeyForProvider),
		isUsingOAuth: wrap(registry, registry.isUsingOAuth),
		isUsingSubscription: wrap(registry, registry.isUsingSubscription),
		registerProvider: wrap(writers, writers.registerProvider),
		unregisterProvider: wrap(writers, writers.unregisterProvider),
		unregisterProviders: wrap(writers, writers.unregisterProviders),
	};
	return Object.freeze(view);
}

export async function requestAuthOrThrow(
	registry: Pick<ModelRegistryContract, "getApiKeyAndHeaders">,
	model: Model<Api>,
) {
	const result = await registry.getApiKeyAndHeaders(model);
	if (!result.ok) throw new Error(result.error);
	return result;
}

export function cloneProviderConfigInput(config: ProviderConfigInput): ProviderConfigInput {
	return {
		...config,
		headers: config.headers ? { ...config.headers } : undefined,
		oauth: config.oauth ? { ...config.oauth } : undefined,
		// Model data is declarative. OAuth and stream callbacks above retain their identity.
		models: structuredClone(config.models),
		modelOverrides: structuredClone(config.modelOverrides),
	};
}

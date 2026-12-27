/** Tracks overlapping transactional provider writes and restores shadowed SourceRegistry layer positions. */
import { isDeepStrictEqual } from "node:util";
import { reserveApiProviderOrder } from "@caupulican/pi-ai/api-registry";
import type { Api, Model, OpenAICompletionsCompat } from "@caupulican/pi-ai/types";
import { warnDeprecation } from "../../utils/deprecation.ts";
import { isLegacyEnvVarNameConfigValue } from "../util/resolve-config-value.ts";
import { cloneProviderConfigInput, type ProviderConfigInput } from "./model-registry-contract.ts";
import type { ModelOverride } from "./models-config-schema.ts";

const DEFAULT_MODEL_CONTEXT_WINDOW = 128000;
const DEFAULT_MODEL_MAX_TOKENS = 16384;

export interface ProviderPositionSnapshot {
	apiPositions: Map<string, number>;
	oauthPositions: Map<string, number>;
}

export interface ProviderLayerSnapshot extends ProviderPositionSnapshot {
	config: ProviderConfigInput | undefined;
	generation: number;
}

interface ProviderStackEntry extends ProviderLayerSnapshot {
	readonly entryId: number;
	token: symbol;
	committed?: boolean;
	reset?: boolean;
}

interface ScopeStackEntry {
	token: symbol;
	scope: Set<string> | undefined;
	committed?: boolean;
}

const cloneScope = (scope: Set<string> | undefined): Set<string> | undefined => (scope ? new Set(scope) : undefined);

interface ReplayState {
	config: ProviderConfigInput | undefined;
	apiOwner: ProviderLayerSnapshot | undefined;
	apiOwnerId: number | undefined;
	oauthOwner: ProviderLayerSnapshot | undefined;
	oauthOwnerId: number | undefined;
}

function replayState(base: ProviderLayerSnapshot | undefined, entries: readonly ProviderStackEntry[]): ReplayState {
	let config = base?.config ? cloneProviderConfigInput(base.config) : undefined;
	let apiOwner = config?.streamSimple !== undefined ? base : undefined;
	let apiOwnerId = apiOwner !== undefined ? 0 : undefined;
	let oauthOwner = config?.oauth !== undefined ? base : undefined;
	let oauthOwnerId = oauthOwner !== undefined ? 0 : undefined;
	for (const entry of entries) {
		if (entry.config === undefined) {
			config = undefined;
			apiOwner = undefined;
			apiOwnerId = undefined;
			oauthOwner = undefined;
			oauthOwnerId = undefined;
			continue;
		}
		const prev = config;
		config = entry.reset ? cloneProviderConfigInput(entry.config) : mergeRegisteredProviderConfig(prev, entry.config);
		if (config.streamSimple === undefined) {
			apiOwner = undefined;
			apiOwnerId = undefined;
		} else if (
			entry.reset ||
			entry.config.streamSimple !== undefined ||
			prev?.streamSimple === undefined ||
			(entry.config.api !== undefined && entry.config.api !== prev.api)
		) {
			apiOwner = entry;
			apiOwnerId = entry.entryId;
		}
		if (config.oauth === undefined) {
			oauthOwner = undefined;
			oauthOwnerId = undefined;
		} else if (entry.reset || entry.config.oauth !== undefined || prev?.oauth === undefined) {
			oauthOwner = entry;
			oauthOwnerId = entry.entryId;
		}
	}
	return { config, apiOwner, apiOwnerId, oauthOwner, oauthOwnerId };
}

/**
 * Tracks overlapping transactional provider writes above each provider's committed base.
 * Stores raw per-transaction deltas in chronological order and replays surviving entries over
 * the base on rollback so failed earlier handlers/fields never leak or reorder surviving writes.
 */
export class ProviderMutationStack {
	private readonly bases = new Map<string, ProviderLayerSnapshot>();
	private readonly stacks = new Map<string, ProviderStackEntry[]>();
	private readonly txKeys = new Map<symbol, Set<string>>();
	private readonly scopeBases = new Map<string, Set<string> | undefined>();
	private readonly scopeStacks = new Map<string, ScopeStackEntry[]>();
	private readonly scopeTxKeys = new Map<symbol, Set<string>>();
	private nextEntryId = 0;

	begin(): symbol {
		const token = Symbol("provider-tx");
		this.txKeys.set(token, new Set());
		return token;
	}

	hasOpenTransactions(name: string): boolean {
		return Boolean(this.stacks.get(name)?.some((entry) => !entry.committed));
	}

	recordWrite(
		name: string,
		token: symbol | undefined,
		data: {
			priorPositions: ProviderPositionSnapshot;
			appliedPositions?: ProviderPositionSnapshot;
			priorConfig: ProviderConfigInput | undefined;
			rawConfig: ProviderConfigInput | undefined;
			priorGen: number;
			appliedGen: number;
		},
	): void {
		const { priorPositions, appliedPositions, priorConfig, rawConfig, priorGen, appliedGen } = data;
		const committed = token === undefined;
		const entryToken = token ?? Symbol("external-write");
		if (!committed) {
			let keys = this.txKeys.get(entryToken);
			if (!keys) {
				keys = new Set();
				this.txKeys.set(entryToken, keys);
			}
			keys.add(name);
		}
		let stack = this.stacks.get(name);
		const entryConfig = rawConfig ? cloneProviderConfigInput(rawConfig) : undefined;
		const reset = rawConfig === undefined;
		if (!stack) {
			this.bases.set(name, {
				config: priorConfig ? cloneProviderConfigInput(priorConfig) : undefined,
				generation: priorGen,
				apiPositions: new Map(priorPositions.apiPositions),
				oauthPositions: new Map(priorPositions.oauthPositions),
			});
			stack = [];
			this.stacks.set(name, stack);
		} else {
			const prevReplay = replayState(this.bases.get(name), stack);
			if (prevReplay.apiOwner && priorPositions.apiPositions.size > 0)
				prevReplay.apiOwner.apiPositions = new Map(priorPositions.apiPositions);
			if (prevReplay.oauthOwner && priorPositions.oauthPositions.size > 0)
				prevReplay.oauthOwner.oauthPositions = new Map(priorPositions.oauthPositions);
		}
		const activeApiMove =
			entryConfig !== undefined &&
			(entryConfig.streamSimple !== undefined ||
				(priorConfig?.streamSimple !== undefined &&
					entryConfig.api !== undefined &&
					entryConfig.api !== priorConfig.api));
		const dormantApiMove =
			stack.some((entry) => !entry.committed) &&
			entryConfig?.api !== undefined &&
			entryConfig.streamSimple === undefined &&
			(priorConfig?.streamSimple === undefined || entryConfig.api === priorConfig.api);
		const apiPositions =
			activeApiMove && appliedPositions && appliedPositions.apiPositions.size > 0
				? new Map(appliedPositions.apiPositions)
				: dormantApiMove
					? new Map<string, number>([[entryConfig.api!, reserveApiProviderOrder()]])
					: new Map<string, number>();
		const oauthPositions =
			entryConfig?.oauth !== undefined && appliedPositions && appliedPositions.oauthPositions.size > 0
				? new Map(appliedPositions.oauthPositions)
				: new Map<string, number>();
		stack.push({
			entryId: ++this.nextEntryId,
			token: entryToken,
			config: entryConfig,
			generation: appliedGen,
			reset,
			apiPositions,
			oauthPositions,
			...(committed ? { committed: true } : {}),
		});
		if (committed) this.drainCommittedPrefix(name, stack);
	}

	recordScope(
		name: string,
		priorScope: Set<string> | undefined,
		nextScope: Set<string> | undefined,
		token?: symbol,
	): void {
		if (token !== undefined) {
			let keys = this.scopeTxKeys.get(token);
			if (!keys) {
				keys = new Set();
				this.scopeTxKeys.set(token, keys);
			}
			keys.add(name);
			let stack = this.scopeStacks.get(name);
			if (!stack) {
				this.scopeBases.set(name, cloneScope(priorScope));
				stack = [];
				this.scopeStacks.set(name, stack);
			}
			stack.push({ token, scope: cloneScope(nextScope) });
			return;
		}
		const stack = this.scopeStacks.get(name);
		if (!stack?.some((entry) => !entry.committed)) {
			this.scopeStacks.delete(name);
			this.scopeBases.delete(name);
			return;
		}
		stack.push({ token: Symbol("external-scope-write"), scope: cloneScope(nextScope), committed: true });
		this.drainCommittedScopePrefix(name, stack);
	}

	private drainCommittedScopePrefix(name: string, stack: ScopeStackEntry[]): void {
		let count = 0;
		while (count < stack.length && stack[count]?.committed === true) count++;
		if (count === 0) return;
		this.scopeBases.set(name, cloneScope(stack[count - 1]!.scope));
		stack.splice(0, count);
		if (stack.length === 0) {
			this.scopeStacks.delete(name);
			this.scopeBases.delete(name);
		}
	}

	private forEachTxEntry(token: symbol, visit: (name: string, stack: ProviderStackEntry[]) => void): void {
		const keys = this.txKeys.get(token);
		if (!keys) return;
		for (const name of keys) {
			const stack = this.stacks.get(name);
			if (stack?.some((entry) => entry.token === token)) visit(name, stack);
		}
		this.txKeys.delete(token);
	}

	private drainCommittedPrefix(name: string, stack: ProviderStackEntry[]): void {
		let count = 0;
		while (count < stack.length && stack[count]?.committed === true) count++;
		if (count === 0) return;
		const committedSlice = stack.slice(0, count);
		const prevBase = this.bases.get(name);
		const drained = replayState(prevBase, committedSlice);
		this.bases.set(name, {
			config: drained.config ? cloneProviderConfigInput(drained.config) : undefined,
			generation: committedSlice.at(-1)!.generation,
			apiPositions: new Map(drained.apiOwner?.apiPositions),
			oauthPositions: new Map(drained.oauthOwner?.oauthPositions),
		});
		stack.splice(0, count);
		if (stack.length === 0) {
			this.stacks.delete(name);
			this.bases.delete(name);
		}
	}

	commit(token: symbol): void {
		this.forEachTxEntry(token, (name, stack) => {
			for (const entry of stack) if (entry.token === token) entry.committed = true;
			this.drainCommittedPrefix(name, stack);
		});
		const scopeKeys = this.scopeTxKeys.get(token);
		if (!scopeKeys) return;
		this.scopeTxKeys.delete(token);
		for (const name of scopeKeys) {
			const stack = this.scopeStacks.get(name);
			if (!stack?.some((entry) => entry.token === token)) continue;
			for (const entry of stack) if (entry.token === token) entry.committed = true;
			this.drainCommittedScopePrefix(name, stack);
		}
	}

	rollback(token: symbol): {
		providers: Array<{
			name: string;
			restore: ProviderLayerSnapshot;
			wasTop: boolean;
			keepLiveApi: boolean;
			keepLiveOAuth: boolean;
		}>;
		scopes: Array<{ name: string; scope: Set<string> | undefined }>;
	} {
		const providers: Array<{
			name: string;
			restore: ProviderLayerSnapshot;
			wasTop: boolean;
			keepLiveApi: boolean;
			keepLiveOAuth: boolean;
		}> = [];
		this.forEachTxEntry(token, (name, stack) => {
			const base = this.bases.get(name);
			const wasTop = stack.at(-1)?.token === token;
			const before = replayState(base, stack);
			const remaining = stack.filter((entry) => entry.token !== token);
			stack.length = 0;
			stack.push(...remaining);
			const after = replayState(base, stack);
			const keepLiveApi =
				before.apiOwnerId !== undefined &&
				before.apiOwnerId === after.apiOwnerId &&
				before.config?.api === after.config?.api;
			const keepLiveOAuth = before.oauthOwnerId !== undefined && before.oauthOwnerId === after.oauthOwnerId;
			if (stack.length === 0) {
				this.stacks.delete(name);
				this.bases.delete(name);
				if (base)
					providers.push({
						name,
						restore: { ...base, config: after.config },
						wasTop: true,
						keepLiveApi,
						keepLiveOAuth,
					});
				return;
			}
			const apiOwnerChanged = before.apiOwnerId !== after.apiOwnerId || before.config?.api !== after.config?.api;
			const oauthOwnerChanged = before.oauthOwnerId !== after.oauthOwnerId;
			if (wasTop || apiOwnerChanged || oauthOwnerChanged || !isDeepStrictEqual(before.config, after.config)) {
				providers.push({
					name,
					restore: {
						config: after.config,
						generation: stack.at(-1)!.generation,
						apiPositions: new Map(after.apiOwner?.apiPositions),
						oauthPositions: new Map(after.oauthOwner?.oauthPositions),
					},
					wasTop,
					keepLiveApi,
					keepLiveOAuth,
				});
			}
			this.drainCommittedPrefix(name, stack);
		});
		const scopes: Array<{ name: string; scope: Set<string> | undefined }> = [];
		const scopeKeys = this.scopeTxKeys.get(token);
		if (scopeKeys) {
			this.scopeTxKeys.delete(token);
			for (const name of scopeKeys) {
				const stack = this.scopeStacks.get(name);
				if (!stack?.some((entry) => entry.token === token)) continue;
				const wasTop = stack.at(-1)?.token === token;
				const remaining = stack.filter((entry) => entry.token !== token);
				stack.length = 0;
				stack.push(...remaining);
				if (stack.length === 0) {
					const base = this.scopeBases.get(name);
					this.scopeStacks.delete(name);
					this.scopeBases.delete(name);
					if (wasTop) scopes.push({ name, scope: cloneScope(base) });
					continue;
				}
				if (wasTop) scopes.push({ name, scope: cloneScope(stack.at(-1)!.scope) });
				this.drainCommittedScopePrefix(name, stack);
			}
		}
		return { providers, scopes };
	}

	/** An external non-transactional write becomes the authoritative owner for this name. */
	clearProvider(name: string): void {
		this.stacks.delete(name);
		this.bases.delete(name);
	}

	clear(): void {
		this.stacks.clear();
		this.bases.clear();
		this.txKeys.clear();
		this.scopeStacks.clear();
		this.scopeBases.clear();
		this.scopeTxKeys.clear();
	}
}

/** Undefined fields retain their previous registration. */
export function mergeRegisteredProviderConfig(
	existing: ProviderConfigInput | undefined,
	config: ProviderConfigInput,
): ProviderConfigInput {
	if (!existing) return cloneProviderConfigInput(config);
	const merged = cloneProviderConfigInput(existing);
	for (const k of Object.keys(config) as (keyof ProviderConfigInput)[]) {
		if (config[k] !== undefined) (merged as Record<string, unknown>)[k] = config[k];
	}
	if (config.models === undefined && config.baseUrl !== undefined && merged.models) {
		merged.models = merged.models.map((model) => ({ ...model, baseUrl: config.baseUrl }));
	}
	return merged;
}

export function validateProviderConfig(providerName: string, config: ProviderConfigInput): void {
	if (config.streamSimple && !config.api) {
		throw new Error(`Provider ${providerName}: "api" is required when registering streamSimple.`);
	}
	if (!config.models || config.models.length === 0) return;
	if (!config.baseUrl) throw new Error(`Provider ${providerName}: "baseUrl" is required when defining models.`);
	if (!config.apiKey && !config.oauth) {
		throw new Error(`Provider ${providerName}: "apiKey" or "oauth" is required when defining models.`);
	}
	for (const modelDef of config.models) {
		if (!(modelDef.api || config.api)) {
			throw new Error(`Provider ${providerName}, model ${modelDef.id}: no "api" specified.`);
		}
	}
}

/** Keep assumed limits distinguishable from explicit declarations when selecting workers. */
export function configuredModel(
	provider: string,
	modelDef: NonNullable<ProviderConfigInput["models"]>[number],
	api: Api,
	baseUrl: string,
): Model<Api> {
	return {
		id: modelDef.id,
		name: modelDef.name,
		provider,
		api,
		baseUrl,
		reasoning: modelDef.reasoning,
		defaultThinkingLevel: modelDef.defaultThinkingLevel,
		thinkingLevelMap: modelDef.thinkingLevelMap,
		input: modelDef.input,
		cost: modelDef.cost,
		headers: undefined,
		compat: modelDef.compat,
		contextWindow: modelDef.contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW,
		...(modelDef.contextWindow === undefined ? { contextWindowDefaulted: true } : {}),
		textToolCallProtocol: modelDef.textToolCallProtocol,
		...(modelDef.textToolCallProtocol === undefined ? { toolCallingUndeclared: true } : {}),
		maxTokens: modelDef.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
	};
}

function migrateLegacyRegisterProviderConfigValue(providerName: string, field: string, value: string): string {
	if (!isLegacyEnvVarNameConfigValue(value)) return value;
	warnDeprecation(
		`registerProvider("${providerName}") ${field} value "${value}" is treated as a legacy environment variable reference. This will no longer be detected as an environment variable reference in a future release. Pass "$${value}" instead.`,
	);
	return `$${value}`;
}

/**
 * Migrate only the detached registry copy, including credentials in per-model headers.
 * @deprecated Pass `$VAR` env references instead; remove when bare env var names are dropped.
 */
export function migrateLegacyRegisterProviderConfigValues(
	provider: string,
	input: ProviderConfigInput,
): ProviderConfigInput {
	const config = cloneProviderConfigInput(input);
	const migrate = (field: string, headers?: Record<string, string>) => {
		if (!headers) return;
		for (const [key, value] of Object.entries(headers))
			headers[key] = migrateLegacyRegisterProviderConfigValue(provider, `${field} header "${key}"`, value);
	};
	if (config.apiKey) config.apiKey = migrateLegacyRegisterProviderConfigValue(provider, "apiKey", config.apiKey);
	migrate("headers", config.headers);
	for (const model of config.models ?? []) migrate(`model "${model.id}" headers`, model.headers);
	return config;
}

export function mergeCompat(
	baseCompat: Model<Api>["compat"],
	overrideCompat: ModelOverride["compat"],
): Model<Api>["compat"] | undefined {
	if (!overrideCompat) return baseCompat;
	// These are the only nested routing fields. All other compatibility fields replace their base.
	const base = baseCompat as OpenAICompletionsCompat | undefined;
	const override = overrideCompat as OpenAICompletionsCompat;
	const merged = { ...base, ...override };
	if (base?.openRouterRouting || override.openRouterRouting)
		merged.openRouterRouting = { ...base?.openRouterRouting, ...override.openRouterRouting };
	if (base?.vercelGatewayRouting || override.vercelGatewayRouting)
		merged.vercelGatewayRouting = { ...base?.vercelGatewayRouting, ...override.vercelGatewayRouting };
	return merged;
}

/**
 * Deep merge a model override into a model.
 * Handles nested objects (cost, compat) by merging rather than replacing.
 */
export function applyModelOverride(model: Model<Api>, override: ModelOverride): Model<Api> {
	const result = { ...model };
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
	result.compat = mergeCompat(model.compat, override.compat);
	return result;
}

export function cloneMapValues<K, V>(source: ReadonlyMap<K, V>, clone: (value: V) => V): Map<K, V> {
	return new Map(Array.from(source, ([key, value]) => [key, clone(value)]));
}

export function cloneModels(models: readonly Model<Api>[]): Model<Api>[] {
	return models.map((model) => structuredClone(model));
}

/** Tracks overlapping transactional provider writes and restores shadowed SourceRegistry layer positions. */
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
}

interface ProviderStackEntry extends ProviderLayerSnapshot {
	token: symbol;
}

/**
 * Tracks overlapping transactional provider writes above each provider's committed base.
 * Rolling back a superseded transaction removes only its entry so an abandoned write is never resurrected,
 * while restoring a shadowed owner replays its saved SourceRegistry layer indices.
 */
export class ProviderMutationStack {
	private readonly bases = new Map<string, ProviderLayerSnapshot>();
	private readonly stacks = new Map<string, ProviderStackEntry[]>();
	private readonly txKeys = new Map<symbol, Set<string>>();

	begin(): symbol {
		const token = Symbol("provider-tx");
		this.txKeys.set(token, new Set());
		return token;
	}

	record(
		name: string,
		token: symbol,
		priorPositions: ProviderPositionSnapshot,
		priorConfig: ProviderConfigInput | undefined,
		nextConfig: ProviderConfigInput | undefined,
	): void {
		let keys = this.txKeys.get(token);
		if (!keys) {
			keys = new Set();
			this.txKeys.set(token, keys);
		}
		keys.add(name);
		let stack = this.stacks.get(name);
		if (!stack) {
			this.bases.set(name, {
				config: priorConfig ? cloneProviderConfigInput(priorConfig) : undefined,
				apiPositions: new Map(priorPositions.apiPositions),
				oauthPositions: new Map(priorPositions.oauthPositions),
			});
			stack = [];
			this.stacks.set(name, stack);
		} else {
			const previousTop = stack.at(-1);
			if (previousTop && previousTop.token !== token) {
				previousTop.apiPositions = new Map(priorPositions.apiPositions);
				previousTop.oauthPositions = new Map(priorPositions.oauthPositions);
			}
			const existingIndex = stack.findIndex((entry) => entry.token === token);
			if (existingIndex !== -1) stack.splice(existingIndex, 1);
		}
		stack.push({
			token,
			config: nextConfig ? cloneProviderConfigInput(nextConfig) : undefined,
			apiPositions: new Map(),
			oauthPositions: new Map(),
		});
	}

	private forEachTxEntry(
		token: symbol,
		visit: (name: string, stack: ProviderStackEntry[], index: number) => void,
	): void {
		const keys = this.txKeys.get(token);
		if (!keys) return;
		for (const name of keys) {
			const stack = this.stacks.get(name);
			if (!stack) continue;
			const index = stack.findIndex((entry) => entry.token === token);
			if (index !== -1) visit(name, stack, index);
		}
		this.txKeys.delete(token);
	}

	commit(token: symbol): void {
		this.forEachTxEntry(token, (name, stack, index) => {
			if (index === stack.length - 1) {
				this.stacks.delete(name);
				this.bases.delete(name);
				return;
			}
			const committed = stack[index]!;
			this.bases.set(name, {
				config: committed.config ? cloneProviderConfigInput(committed.config) : undefined,
				apiPositions: new Map(committed.apiPositions),
				oauthPositions: new Map(committed.oauthPositions),
			});
			stack.splice(0, index + 1);
		});
	}

	rollback(token: symbol): Array<{ name: string; restore: ProviderLayerSnapshot }> {
		const restores: Array<{ name: string; restore: ProviderLayerSnapshot }> = [];
		this.forEachTxEntry(token, (name, stack, index) => {
			const wasTop = index === stack.length - 1;
			stack.splice(index, 1);
			if (!wasTop) return;
			if (stack.length > 0) {
				restores.push({ name, restore: stack[stack.length - 1]! });
			} else {
				const base = this.bases.get(name);
				this.stacks.delete(name);
				this.bases.delete(name);
				if (base) restores.push({ name, restore: base });
			}
		});
		return restores;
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
	}
}

/** Undefined fields retain their previous registration. */
export function mergeRegisteredProviderConfig(
	existing: ProviderConfigInput | undefined,
	config: ProviderConfigInput,
): ProviderConfigInput {
	if (!existing) return config;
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

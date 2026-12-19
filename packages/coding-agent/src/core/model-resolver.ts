/**
 * Model resolution, scoping, and initial selection
 */

import {
	findCatalogAlias,
	getModels,
	getProviders,
	modelsAreEqual,
	retiredDaybreakModelError,
} from "@caupulican/pi-ai/models";
import type { Api, KnownProvider, Model } from "@caupulican/pi-ai/types";
import { Minimatch } from "minimatch";
import type { ThinkingLevel } from "../kernel/index.ts";
import { isValidThinkingLevel } from "../kernel/thinking-level.ts";
import { findRenamedFreeTierModel, isCommandCodeReference } from "./models/catalog-reference.ts";
import { selectLatestProviderModel } from "./models/latest-model-selector.ts";
import { formatModelRef, modelIdentityKey } from "./models/model-identity.ts";
import type { SettingsManager } from "./settings-manager.ts";

/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface ModelResolverModelSource {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAll(): Model<Api>[];
	getAvailable(): Model<Api>[];
	hasConfiguredAuth(model: Model<Api>): boolean;
	isModelInProviderScope?(model: Model<Api>): boolean;
}

/** Provider priority when selecting an initial or fallback model across multiple authenticated providers. */
const DEFAULT_PROVIDER_PRIORITY: readonly string[] = [
	"amazon-bedrock",
	"anthropic",
	"openai",
	"fugu",
	"azure-openai-responses",
	"openai-codex",
	"google-antigravity",
	"deepseek",
	"google",
	"google-vertex",
	"github-copilot",
	"openrouter",
	"vercel-ai-gateway",
	"xai",
	"groq",
	"cerebras",
	"zai",
	"mistral",
	"minimax",
	"minimax-cn",
	"moonshotai",
	"moonshotai-cn",
	"huggingface",
	"fireworks",
	"together",
	"opencode",
	"opencode-go",
	"kimi-coding",
	"command-code",
	"llama-cpp",
	"cloudflare-workers-ai",
	"cloudflare-ai-gateway",
	"qwen-token-plan",
	"qwen-token-plan-cn",
	"xiaomi",
	"xiaomi-token-plan-cn",
	"xiaomi-token-plan-ams",
	"xiaomi-token-plan-sgp",
	"typesafe",
];

const KNOWN_DEFAULT_PROVIDERS: ReadonlySet<string> = new Set([...DEFAULT_PROVIDER_PRIORITY, ...getProviders()]);

/**
 * Resolve the latest default (flagship/general) model for a built-in provider on the fly from `availableModels`.
 * Works for both static catalog providers and runtime-discovered providers (such as `google-antigravity`).
 * Returns `undefined` for custom/unknown providers so callers preserve the provider's declared first model
 * instead of re-ranking user-defined models or cloning another model's capabilities onto custom ids.
 */
export function resolveDefaultModelForProvider(
	provider: string,
	availableModels: readonly Model<Api>[],
): Model<Api> | undefined {
	if (!KNOWN_DEFAULT_PROVIDERS.has(provider)) return undefined;
	return selectLatestProviderModel(provider, availableModels, { tier: "default" });
}

function buildDefaultModelPerProvider(): Record<KnownProvider, string> {
	const defaults = {} as Record<KnownProvider, string>;
	for (const provider of getProviders()) {
		const models = getModels(provider);
		defaults[provider] = resolveDefaultModelForProvider(provider, models)?.id ?? models[0]?.id ?? "";
	}
	return defaults;
}

/** Dynamically derived default model IDs for each known catalog provider (never pinned to stale versions). */
export const defaultModelPerProvider: Record<KnownProvider, string> = buildDefaultModelPerProvider();

function pickDefaultAvailableModel(availableModels: readonly Model<Api>[]): Model<Api> | undefined {
	if (availableModels.length === 0) return undefined;
	for (const provider of KNOWN_DEFAULT_PROVIDERS) {
		const match = resolveDefaultModelForProvider(provider, availableModels);
		if (match) return match;
	}
	return availableModels[0];
}

export interface ScopedModel {
	model: Model<Api>;
	/** Thinking level if explicitly specified in pattern (e.g., "model:high"), undefined otherwise */
	thinkingLevel?: ThinkingLevel;
}

/** User-friendly aliases for CLI provider names. Keep canonical provider IDs authoritative. */
export const cliProviderAliases: Record<string, string> = {
	chatgpt: "openai-codex",
	codex: "openai-codex",
	"openai-codex-subscription": "openai-codex",
	"openai-subscription": "openai-codex",
	claude: "anthropic",
	"claude-pro": "anthropic",
	"claude-max": "anthropic",
	grok: "xai",
	supergrok: "xai",
};

function buildProviderLookup(availableModels: Model<Api>[]): Map<string, string> {
	const providerMap = new Map<string, string>();
	for (const model of availableModels) {
		providerMap.set(model.provider.toLowerCase(), model.provider);
	}
	for (const [alias, canonical] of Object.entries(cliProviderAliases)) {
		const normalizedAlias = alias.toLowerCase();
		if (providerMap.has(normalizedAlias)) continue;
		const resolvedCanonical = providerMap.get(canonical.toLowerCase());
		if (resolvedCanonical) {
			providerMap.set(normalizedAlias, resolvedCanonical);
		}
	}
	return providerMap;
}

/**
 * Helper to check if a model ID looks like an alias (no date suffix)
 * Dates are typically in format: -20241022 or -20250929
 */
function isAlias(id: string): boolean {
	// Check if ID ends with -latest
	if (id.endsWith("-latest")) return true;

	// Check if ID ends with a date pattern (-YYYYMMDD)
	const datePattern = /-\d{8}$/;
	return !datePattern.test(id);
}

/** A qualified reference takes precedence over a literal ID that itself contains a slash. */
export function exactModelReferenceMatches(reference: string, models: readonly Model<Api>[]): Model<Api>[] {
	const lower = reference.trim().toLowerCase();
	if (!lower) return [];
	const slash = lower.indexOf("/");
	if (slash !== -1) {
		const canonical = models.filter((model) => formatModelRef(model).toLowerCase() === lower);
		if (canonical.length) return canonical;
		const provider = lower.slice(0, slash).trim();
		const id = lower.slice(slash + 1).trim();
		if (provider && id && provider.length + id.length + 1 !== lower.length) {
			const qualified = models.filter(
				(model) => model.provider.toLowerCase() === provider && model.id.toLowerCase() === id,
			);
			if (qualified.length) return qualified;
		}
		const alias = findCatalogAlias(
			models,
			provider,
			reference
				.trim()
				.slice(slash + 1)
				.trim(),
		);
		if (alias) return [alias];
		if (provider === "command-code") return [];
	}
	return models.filter((model) => model.id.toLowerCase() === lower);
}

/** Strict selectors must reject ambiguous IDs even when only one provider is available. */
export function findExactModelReferenceMatch(reference: string, models: readonly Model<Api>[]): Model<Api> | undefined {
	const matches = exactModelReferenceMatches(reference, models);
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * True when `token` names a model: the id of one of `models`, or `<provider>/<anything>` with the provider of one of
 * them. A provider-qualified token is always a model reference, so the resolver either finds it or reports the failure
 * instead of the token turning into instruction text. A bare token must be an exact id: a fuzzy match would read an
 * instruction word as a model.
 */
export function isModelReference(token: string, models: readonly Model<Api>[]): boolean {
	const lower = token.trim().toLowerCase();
	if (!lower) return false;
	const slash = lower.indexOf("/");
	const provider = slash > 0 ? lower.slice(0, slash) : undefined;
	return models.some(
		(model) =>
			model.id.toLowerCase() === lower ||
			(provider !== undefined && model.provider.toLowerCase() === provider && lower.length > slash + 1),
	);
}

/**
 * Try to match a pattern to a model from the available models list.
 * Returns the matched model or undefined if no match found.
 */
function tryMatchModel(modelPattern: string, availableModels: Model<Api>[], provider?: string): Model<Api> | undefined {
	const exactMatch = findExactModelReferenceMatch(modelPattern, availableModels);
	if (exactMatch) {
		return exactMatch;
	}

	// A provider's published aliases apply only within that provider. Never use one to break a bare-ID tie.
	if (provider) {
		const alias = findCatalogAlias(availableModels, provider, modelPattern);
		if (alias) return alias;
	}
	// A removed Flash ID is not a request for its Fast or Ultrafast sibling.
	if (provider === "command-code" || (!provider && isCommandCodeReference(modelPattern))) return undefined;

	// No exact match - fall back to partial matching
	const query = modelPattern.toLowerCase();
	const matches = availableModels.filter(
		(m) => m.id.toLowerCase().includes(query) || m.name?.toLowerCase().includes(query),
	);

	if (matches.length === 0) {
		const trimmed = modelPattern.trim();
		const slashIndex = trimmed.indexOf("/");
		if (slashIndex !== -1) {
			const provider = trimmed.substring(0, slashIndex).trim();
			const modelId = trimmed.substring(slashIndex + 1).trim();
			if (provider && modelId) {
				const renamedWithProvider = findRenamedFreeTierModel(availableModels, provider, modelId);
				if (renamedWithProvider) return renamedWithProvider;
				if (availableModels.some((model) => model.provider.toLowerCase() === provider.toLowerCase())) {
					return undefined;
				}
			}
		}
		return findRenamedFreeTierModel(availableModels, undefined, trimmed);
	}

	// Separate into aliases and dated versions
	const aliases = matches.filter((m) => isAlias(m.id));
	const datedVersions = matches.filter((m) => !isAlias(m.id));

	if (aliases.length > 0) {
		// Prefer alias - if multiple aliases, pick the one that sorts highest
		aliases.sort((a, b) => b.id.localeCompare(a.id));
		return aliases[0];
	} else {
		// No alias found, pick latest dated version
		datedVersions.sort((a, b) => b.id.localeCompare(a.id));
		return datedVersions[0];
	}
}

export interface ParsedModelResult {
	model: Model<Api> | undefined;
	/** Thinking level if explicitly specified in pattern, undefined otherwise */
	thinkingLevel?: ThinkingLevel;
	warning: string | undefined;
}

function buildFallbackModel(provider: string, modelId: string, availableModels: Model<Api>[]): Model<Api> | undefined {
	const providerModels = availableModels.filter((m) => m.provider === provider);
	if (providerModels.length === 0) return undefined;

	const baseModel = resolveDefaultModelForProvider(provider, providerModels) ?? providerModels[0];

	return {
		...baseModel,
		catalogAliases: undefined,
		catalogMinimumPlan: undefined,
		id: modelId,
		name: modelId,
	};
}

/**
 * Parse a pattern to extract model and thinking level.
 * Handles models with colons in their IDs (e.g., OpenRouter's :exacto suffix).
 *
 * Algorithm:
 * 1. Try to match full pattern as a model
 * 2. If found, return it with "off" thinking level
 * 3. If not found and has colons, split on last colon:
 *    - If suffix is valid thinking level, use it and recurse on prefix
 *    - If suffix is invalid, warn and recurse on prefix with "off"
 *
 * @internal Exported for testing
 */
export function parseModelPattern(
	pattern: string,
	availableModels: Model<Api>[],
	options?: { allowInvalidThinkingLevelFallback?: boolean; catalogProvider?: string },
): ParsedModelResult {
	// Try exact match first
	const exactMatch = tryMatchModel(pattern, availableModels, options?.catalogProvider);
	if (exactMatch) {
		return { model: exactMatch, thinkingLevel: undefined, warning: undefined };
	}

	// No match - try splitting on last colon if present
	const lastColonIndex = pattern.lastIndexOf(":");
	if (lastColonIndex === -1) {
		// No colons, pattern simply doesn't match any model
		return { model: undefined, thinkingLevel: undefined, warning: undefined };
	}

	const prefix = pattern.substring(0, lastColonIndex);
	const suffix = pattern.substring(lastColonIndex + 1);

	if (isValidThinkingLevel(suffix)) {
		// Valid thinking level - recurse on prefix and use this level
		const result = parseModelPattern(prefix, availableModels, options);
		if (result.model) {
			// Only use this thinking level if no warning from inner recursion
			return {
				model: result.model,
				thinkingLevel: result.warning ? undefined : suffix,
				warning: result.warning,
			};
		}
		return result;
	} else {
		// Invalid suffix
		const allowFallback = options?.allowInvalidThinkingLevelFallback ?? !isCommandCodeReference(pattern);
		if (!allowFallback) {
			// In strict mode (CLI --model parsing), treat it as part of the model id and fail.
			// This avoids accidentally resolving to a different model.
			return { model: undefined, thinkingLevel: undefined, warning: undefined };
		}

		// Scope mode: recurse on prefix and warn
		const result = parseModelPattern(prefix, availableModels, options);
		if (result.model) {
			return {
				model: result.model,
				thinkingLevel: undefined,
				warning: `Invalid thinking level "${suffix}" in pattern "${pattern}". Using default instead.`,
			};
		}
		return result;
	}
}

/**
 * Resolve model patterns to actual Model objects with optional thinking levels
 * Format: "pattern:level" where :level is optional
 * For each pattern, finds all matching models and picks the best version:
 * 1. Prefer alias (e.g., claude-sonnet-4-5) over dated versions (claude-sonnet-4-5-20250929)
 * 2. If no alias, pick the latest dated version
 *
 * Supports models with colons in their IDs (e.g., OpenRouter's model:exacto).
 * The algorithm tries to match the full pattern first, then progressively
 * strips colon-suffixes to find a match.
 */
export interface ModelScopeDiagnostic {
	type: "warning";
	code: "no-match" | "invalid-thinking-level";
	message: string;
	pattern: string;
}

export interface ResolveModelScopeResult extends ModelScope {
	diagnostics: ModelScopeDiagnostic[];
}

export interface ModelScope {
	scopedModels: ScopedModel[];
	/** Exact IDs inherit effort when undefined. Null marks a raw pattern to retry after a registry refresh. */
	selection: ReadonlyMap<string, ThinkingLevel | undefined | null>;
}

interface ModelAvailabilitySource {
	getAvailable(): Model<Api>[] | Promise<Model<Api>[]>;
}

export async function resolveModelScopeWithDiagnostics(
	patterns: string[] | ModelScope["selection"],
	modelSource: ModelAvailabilitySource,
): Promise<ResolveModelScopeResult> {
	const availableModels = await modelSource.getAvailable();
	const catalog = Array.isArray(patterns)
		? undefined
		: new Map(availableModels.map((model) => [formatModelRef(model), model]));
	const scopedModels: ScopedModel[] = [];
	const diagnostics: ModelScopeDiagnostic[] = [];
	const seen = new Set<string>();
	const selection = new Map<string, ThinkingLevel | undefined | null>();
	const include = (model: Model<Api>, thinkingLevel: ThinkingLevel | undefined) => {
		const key = modelIdentityKey(model.provider, model.id);
		if (seen.has(key)) return;
		seen.add(key);
		scopedModels.push({ model, thinkingLevel });
		selection.set(formatModelRef(model), thinkingLevel);
	};
	const unmatched = (pattern: string) => {
		diagnostics.push({ type: "warning", code: "no-match", message: `No models match pattern "${pattern}"`, pattern });
		selection.set(pattern, null);
	};

	for (const entry of patterns) {
		// A resolved identity stays exact, even when a similarly named model appears while it is offline.
		if (typeof entry !== "string" && entry[1] !== null) {
			const [ref, level] = entry;
			const model = catalog?.get(ref);
			if (model) include(model, level);
			else selection.set(ref, level);
			continue;
		}
		const pattern = typeof entry === "string" ? entry : entry[0];
		// Check if pattern contains glob characters
		if (pattern.includes("*") || pattern.includes("?") || pattern.includes("[")) {
			// Extract optional thinking level suffix (e.g., "provider/*:high")
			const colonIdx = pattern.lastIndexOf(":");
			let globPattern = pattern;
			let thinkingLevel: ThinkingLevel | undefined;

			if (colonIdx !== -1) {
				const suffix = pattern.substring(colonIdx + 1);
				if (isValidThinkingLevel(suffix)) {
					thinkingLevel = suffix;
					globPattern = pattern.substring(0, colonIdx);
				}
			}

			const exactMatch = findExactModelReferenceMatch(globPattern, availableModels);
			if (exactMatch) {
				include(exactMatch, thinkingLevel);
				continue;
			}

			// A glob matching an already included model is still a match.
			const glob = new Minimatch(globPattern, { nocase: true });
			const commandCode = isCommandCodeReference(globPattern);
			let matched = false;
			for (const model of availableModels) {
				if (commandCode && model.provider !== "command-code") continue;
				if (!glob.match(formatModelRef(model)) && !glob.match(model.id)) continue;
				matched = true;
				include(model, thinkingLevel);
			}
			if (!matched) unmatched(pattern);
			continue;
		}

		const { model, thinkingLevel, warning } = parseModelPattern(pattern, availableModels);

		if (warning) {
			diagnostics.push({ type: "warning", code: "invalid-thinking-level", message: warning, pattern });
		}

		if (model) include(model, thinkingLevel);
		else unmatched(pattern);
	}

	return { scopedModels, diagnostics, selection };
}

export interface ResolveCliModelResult {
	retired?: true;
	model: Model<Api> | undefined;
	thinkingLevel?: ThinkingLevel;
	warning: string | undefined;
	/**
	 * Error message suitable for CLI display.
	 * When set, model will be undefined.
	 */
	error: string | undefined;
}

/** Resolve a configured pattern once. A known but unavailable model may still guide lane recovery. */
export function resolveConfiguredModel(
	pattern: string,
	modelRegistry: ModelResolverModelSource,
):
	| { model: Model<Api>; cause?: undefined }
	| { model?: undefined; cause: "unresolved" }
	| { model?: undefined; cause: "unauthed"; candidate: Model<Api> } {
	const { model } = resolveCliModel({ cliModel: pattern, modelRegistry });
	if (!model) return { cause: "unresolved" };
	return modelRegistry.hasConfiguredAuth(model) ? { model } : { cause: "unauthed", candidate: model };
}

function formatAmbiguousModelReferenceError(modelReference: string, matches: Model<Api>[]): string {
	const candidates = matches.map(formatModelRef).sort();
	return `Model "${modelReference}" is ambiguous. Use one of: ${candidates.join(", ")}.`;
}

/**
 * Resolve a single model from CLI flags.
 *
 * Supports:
 * - --provider <provider> [--model <pattern>]
 * - --model <provider>/<pattern>
 * - Fuzzy matching (same rules as model scoping: exact id, then partial id/name)
 *
 * Note: This does not apply the thinking level by itself, but it may *parse* and
 * return a thinking level from "<pattern>:<thinking>" so the caller can apply it.
 */
export function resolveCliModel(options: {
	cliProvider?: string;
	cliModel?: string;
	modelRegistry: ModelResolverModelSource;
}): ResolveCliModelResult {
	const { cliProvider, modelRegistry } = options;
	const cliModel = options.cliModel?.trim() ?? "";

	if (!cliModel && (!cliProvider || (options.cliModel !== undefined && options.cliModel.length > 0))) {
		return { model: undefined, warning: undefined, error: undefined };
	}

	// Important: use *all* models here, not just models with pre-configured auth.
	// This allows "--api-key" to be used for first-time setup.
	const availableModels = modelRegistry
		.getAll()
		.filter((model) => model.provider !== "command-code" || modelRegistry.isModelInProviderScope?.(model) !== false);
	if (availableModels.length === 0) {
		return {
			model: undefined,
			warning: undefined,
			error: "No models available. Check your installation or add models to models.json.",
		};
	}

	// Build canonical provider lookup (case-insensitive), including friendly aliases.
	const providerMap = buildProviderLookup(availableModels);

	let provider = cliProvider ? providerMap.get(cliProvider.toLowerCase()) : undefined;
	if (cliProvider && !provider) {
		return {
			model: undefined,
			warning: undefined,
			error: `Unknown provider "${cliProvider}". Use --list-models to see available providers/models.`,
		};
	}

	// If no explicit --provider, try to interpret "provider/model" format first.
	// When the prefix before the first slash matches a known provider, prefer that
	// interpretation over matching models whose IDs literally contain slashes
	// (e.g. "zai/glm-5" should resolve to provider=zai, model=glm-5, not to a
	// vercel-ai-gateway model with id "zai/glm-5").
	let pattern = cliModel;
	let inferredProvider = false;

	if (!provider) {
		const slashIndex = cliModel.indexOf("/");
		if (slashIndex !== -1) {
			const maybeProvider = cliModel.substring(0, slashIndex);
			const canonical = providerMap.get(maybeProvider.toLowerCase());
			if (canonical) {
				provider = canonical;
				pattern = cliModel.substring(slashIndex + 1);
				inferredProvider = true;
			}
		}
	}

	if (cliProvider && provider) {
		// If both were provided, tolerate --model <provider>/<pattern> by stripping
		// either the canonical provider prefix or the user-entered alias prefix.
		const prefixes = Array.from(new Set([provider, cliProvider].filter((value) => value.length > 0)));
		for (const candidatePrefix of prefixes) {
			const prefix = `${candidatePrefix}/`;
			if (cliModel.toLowerCase().startsWith(prefix.toLowerCase())) {
				pattern = cliModel.substring(prefix.length);
				break;
			}
		}
	}

	// A removed OpenAI id must not be reconstructed by the custom-model fallback below or matched to another provider.
	const retired = retiredDaybreakModelError(provider, pattern.split(":", 1)[0]);
	if (retired) return { model: undefined, warning: undefined, error: retired, retired: true };

	// If no provider was inferred from the slash, try exact matches without provider inference.
	// This handles models whose IDs naturally contain slashes (e.g. OpenRouter-style IDs).
	if (!provider) {
		const matches = exactModelReferenceMatches(cliModel, availableModels);
		if (matches.length === 1)
			return { model: matches[0], warning: undefined, thinkingLevel: undefined, error: undefined };
		if (matches.length > 1) {
			// Only the CLI resolves an ambiguous bare ID through the authenticated subset.
			if (matches[0]!.id.toLowerCase() === cliModel.toLowerCase()) {
				const available = modelRegistry
					.getAvailable()
					.filter((model) => matches.some((match) => modelsAreEqual(model, match)));
				if (available.length === 1)
					return { model: available[0], warning: undefined, thinkingLevel: undefined, error: undefined };
			}
			return {
				model: undefined,
				warning: undefined,
				thinkingLevel: undefined,
				error: formatAmbiguousModelReferenceError(cliModel, matches),
			};
		}
	}

	const candidates = provider ? availableModels.filter((m) => m.provider === provider) : availableModels;
	if (!cliModel && provider)
		return {
			model: resolveDefaultModelForProvider(provider, candidates) ?? candidates[0],
			warning: undefined,
			error: undefined,
		};
	const { model, thinkingLevel, warning } = parseModelPattern(pattern, candidates, {
		allowInvalidThinkingLevelFallback: false,
		catalogProvider: provider,
	});

	if (model) {
		const alias =
			provider &&
			model.catalogAliases?.find(
				(name) => pattern === name || (thinkingLevel && pattern === name + ":" + thinkingLevel),
			);
		const detail = alias ? 'Model alias "' + alias + '" resolves to "' + formatModelRef(model) + '".' : warning;
		return { model, thinkingLevel, warning: detail, error: undefined };
	}

	// If we inferred a provider from the slash but found no match within that provider,
	// fall back to matching the full input as a raw model id across all models.
	// This handles OpenRouter-style IDs like "openai/gpt-4o:extended" where "openai"
	// looks like a provider but the full string is actually a model id on openrouter.
	if (inferredProvider && provider !== "command-code") {
		const lower = cliModel.toLowerCase();
		const exact = availableModels.find(
			(m) => m.id.toLowerCase() === lower || formatModelRef(m).toLowerCase() === lower,
		);
		if (exact) {
			return { model: exact, warning: undefined, thinkingLevel: undefined, error: undefined };
		}
		// Also try parseModelPattern on the full input against all models
		const fallback = parseModelPattern(cliModel, availableModels, {
			allowInvalidThinkingLevelFallback: false,
		});
		if (fallback.model) {
			return {
				model: fallback.model,
				thinkingLevel: fallback.thinkingLevel,
				warning: fallback.warning,
				error: undefined,
			};
		}
	}

	// Never invent prices and capabilities for an unlisted Command Code or Antigravity ID.
	if (provider && provider !== "google-antigravity" && provider !== "command-code") {
		const fallbackModel = buildFallbackModel(provider, pattern, availableModels);
		if (fallbackModel) {
			const fallbackWarning = warning
				? `${warning} Model "${pattern}" not found for provider "${provider}". Using custom model id.`
				: `Model "${pattern}" not found for provider "${provider}". Using custom model id.`;
			return { model: fallbackModel, thinkingLevel: undefined, warning: fallbackWarning, error: undefined };
		}
	}

	const display = provider ? `${provider}/${pattern}` : cliModel;
	return {
		model: undefined,
		thinkingLevel: undefined,
		warning,
		error: `Model "${display}" not found. Use --list-models to see available models.`,
	};
}

/** A launch scope admits only its own models. Session restoration and profile pins precede the unscoped fallback. */
export function findInitialModel(
	settings: Pick<SettingsManager, "getDefaultProvider" | "getDefaultModel">,
	modelRegistry: ModelResolverModelSource,
	scope?: readonly ScopedModel[],
): { model: Model<Api> | undefined; thinkingLevel?: ThinkingLevel; error?: string } {
	const provider = settings.getDefaultProvider();
	const id = settings.getDefaultModel();
	const retired = id && retiredDaybreakModelError(provider, id);
	if (retired) return { model: undefined, error: retired };
	const saved = provider && id ? modelRegistry.find(provider, id) : undefined;
	if (scope?.length) return (saved && scope.find((item) => modelsAreEqual(item.model, saved))) ?? scope[0];
	return { model: saved ?? pickDefaultAvailableModel(modelRegistry.getAvailable()) };
}

/**
 * The model a freshly launched child `pi` process resolves for itself, evaluated by its parent before
 * launch. An explicit `--provider`/`--model` selection wins; otherwise the child uses the same
 * enabled-model scope, saved default and first-available fallback its own startup uses. `undefined`
 * means the child would resolve no model. Resource-profile model pins are not visible here; the child
 * re-checks its own resolved model authoritatively at startup.
 */
export async function resolveLaunchedChildModel(options: {
	cliProvider?: string;
	cliModel?: string;
	settings: Pick<SettingsManager, "getEnabledModels" | "getDefaultProvider" | "getDefaultModel">;
	modelRegistry: ModelResolverModelSource;
}): Promise<Model<Api> | undefined> {
	const { cliProvider, cliModel, settings, modelRegistry } = options;
	if (cliProvider || cliModel) return resolveCliModel(options).model;
	const enabledModels = settings.getEnabledModels();
	const scopedModels =
		enabledModels && enabledModels.length > 0
			? (await resolveModelScopeWithDiagnostics(enabledModels, modelRegistry)).scopedModels
			: [];
	return findInitialModel(settings, modelRegistry, scopedModels).model;
}

export interface ResolvedProfileModelSettings {
	retired?: true;
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	warning?: string;
	error?: string;
}

export function resolveProfileModelSettings(
	settings: Pick<SettingsManager, "resolveActiveResourceProfiles">,
	modelRegistry: ModelResolverModelSource,
	cwd: string,
	initial?: Pick<ResolvedProfileModelSettings, "model" | "thinkingLevel">,
): ResolvedProfileModelSettings {
	const result: ResolvedProfileModelSettings = { model: initial?.model, thinkingLevel: initial?.thinkingLevel };
	let modelString: string | undefined;
	let thinking: ThinkingLevel | undefined;

	for (const profile of settings.resolveActiveResourceProfiles(cwd)) {
		if (!modelString) modelString = profile?.model;
		if (!thinking) thinking = profile?.thinking;
		if (modelString && thinking) break;
	}

	if (modelString) {
		const resolved = resolveCliModel({ cliModel: modelString, modelRegistry });
		result.error = resolved.error;
		if (resolved.retired && !result.model) result.retired = true;
		result.warning = resolved.warning;
		result.model ??= resolved.model;
		thinking ??= resolved.thinkingLevel;
	}
	result.thinkingLevel ??= thinking;
	return result;
}

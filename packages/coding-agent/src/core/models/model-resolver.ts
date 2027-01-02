/** Model resolution, scoping, and initial selection */
import {
	findCatalogAlias,
	getModels,
	getProviders,
	modelsAreEqual,
	retiredDaybreakModelError,
} from "@caupulican/pi-ai/models";
import type { Api, KnownProvider, Model } from "@caupulican/pi-ai/types";
import { Minimatch } from "minimatch";
import type { ThinkingLevel } from "../../kernel/index.ts";
import { isValidThinkingLevel } from "../../kernel/thinking-level.ts";
import type { SettingsManager } from "../settings/settings-manager.ts";
import {
	findRenamedFreeTierModel,
	isCommandCodeReference,
	type ModelCatalogOptions,
	withdrawnModelError,
} from "./catalog-reference.ts";
import { selectLatestProviderModel } from "./latest-model-selector.ts";
import { formatModelRef, modelIdentityKey } from "./model-identity.ts";
/** The model registry members this module uses, declared by the module itself; the composition root passes the ModelRegistry. */
export interface ModelResolverModelSource {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAll(options?: ModelCatalogOptions): Model<Api>[];
	getAvailable(options?: ModelCatalogOptions): Model<Api>[];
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
/** Resolve the latest default (flagship/general) model for a built-in provider on the fly from `availableModels`. Works for both static catalog providers and runtime-discovered providers (such as `google-antigravity`). Returns `undefined` for custom/unknown providers so callers preserve the provider's declared first model instead of re-ranking user-defined models or cloning another model's capabilities onto custom ids. */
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
		if (withdrawnModelError(provider, id)) return [];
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
/** True when `token` names a model: the id of one of `models`, or `<provider>/<anything>` with the provider of one of them. A provider-qualified token is always a model reference, so the resolver either finds it or reports the failure instead of the token turning into instruction text. A bare token must be an exact id: a fuzzy match would read an instruction word as a model. */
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
/** A guessed subscription ID could inherit a sibling's model override and route to a different model. */
function hasGrokSubscription(provider: string | undefined, models: Model<Api>[]): boolean {
	return (
		provider === "xai" &&
		models.some(
			(m) => m.provider === "xai" && m.compat && "requestFormat" in m.compat && m.compat.requestFormat === "xai-cli",
		)
	);
}
/** Try to match a pattern to a model from the available models list. Returns the matched model or undefined if no match found. */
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
	if (
		provider === "command-code" ||
		(!provider && isCommandCodeReference(modelPattern)) ||
		(/^grok-/i.test(modelPattern) && hasGrokSubscription(provider, availableModels))
	)
		return undefined;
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
	// A rolling alias leads dated snapshots. Within either group the highest ID wins.
	const aliases = matches.filter((m) => !/-\d{8}$/.test(m.id));
	return (aliases.length ? aliases : matches).sort((a, b) => b.id.localeCompare(a.id))[0];
}
export interface ParsedModelResult {
	error?: string;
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
/** A colon may belong to a model ID. Try the full name before splitting off a thinking level. */
export function parseModelPattern(
	pattern: string,
	availableModels: Model<Api>[],
	options?: { allowInvalidThinkingLevelFallback?: boolean; catalogProvider?: string },
): ParsedModelResult {
	const provider = options?.catalogProvider;
	const retired = withdrawnModelError(provider, pattern, availableModels);
	if (retired) return { model: undefined, warning: undefined, error: retired };
	const model = tryMatchModel(pattern, availableModels, provider);
	const colon = pattern.lastIndexOf(":");
	if (model || colon === -1) return { model, thinkingLevel: undefined, warning: undefined };
	const suffix = pattern.slice(colon + 1);
	const valid = isValidThinkingLevel(suffix);
	if (!valid && !(options?.allowInvalidThinkingLevelFallback ?? !isCommandCodeReference(pattern)))
		return { model: undefined, thinkingLevel: undefined, warning: undefined };
	const result = parseModelPattern(pattern.slice(0, colon), availableModels, options);
	if (!result.model) return result;
	if (valid) return { ...result, thinkingLevel: result.warning ? undefined : suffix };
	return {
		model: result.model,
		thinkingLevel: undefined,
		warning: `Invalid thinking level "${suffix}" in pattern "${pattern}". Using default instead.`,
	};
}
/** Per-pattern diagnostics keep withdrawn exact choices distinct from empty matches. */
export interface ModelScopeDiagnostic {
	type: "warning" | "error";
	code: "no-match" | "invalid-thinking-level" | "retired";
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
	getAvailable(options?: ModelCatalogOptions): Model<Api>[] | Promise<Model<Api>[]>;
}
export async function resolveModelScopeWithDiagnostics(
	patterns: string[] | ModelScope["selection"],
	modelSource: ModelAvailabilitySource,
): Promise<ResolveModelScopeResult> {
	const availableModels = await modelSource.getAvailable({ includeHidden: true });
	// A scope can restore an exact hidden ID. A glob or bare name must never opt into one.
	const automatic = availableModels.filter((model) => !model.catalogHidden);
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
			else {
				const message = withdrawnModelError(undefined, ref);
				if (message) diagnostics.push({ type: "error", code: "retired", message, pattern: ref });
				selection.set(ref, level);
			}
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
			const exactMatch = findExactModelReferenceMatch(globPattern, automatic);
			if (exactMatch) {
				include(exactMatch, thinkingLevel);
				continue;
			}
			// A glob matching an already included model is still a match.
			const glob = new Minimatch(globPattern, { nocase: true });
			const commandCode = isCommandCodeReference(globPattern);
			let matched = false;
			for (const model of automatic) {
				if (commandCode && model.provider !== "command-code") continue;
				if (!glob.match(formatModelRef(model)) && !glob.match(model.id)) continue;
				matched = true;
				include(model, thinkingLevel);
			}
			if (!matched) unmatched(pattern);
			continue;
		}
		const { model, thinkingLevel, warning, error } = parseModelPattern(
			pattern,
			isCommandCodeReference(pattern) ? availableModels : automatic,
		);
		if (error) {
			diagnostics.push({ type: "error", code: "retired", message: error, pattern });
			selection.set(pattern, null);
			continue;
		}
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
	/** Error message suitable for CLI display. When set, model will be undefined. */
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
function unresolvedCliModel(error?: string): ResolveCliModelResult {
	return { model: undefined, warning: undefined, error };
}
/** Resolve --provider and/or --model using scope matching. The caller applies any parsed thinking level. */
export function resolveCliModel(options: {
	cliProvider?: string;
	cliModel?: string;
	modelRegistry: ModelResolverModelSource;
}): ResolveCliModelResult {
	const { cliProvider, modelRegistry } = options;
	const cliModel = options.cliModel?.trim() ?? "";
	if (!cliModel && (!cliProvider || (options.cliModel !== undefined && options.cliModel.length > 0))) {
		return unresolvedCliModel();
	}
	// Important: use *all* models here, not just models with pre-configured auth.
	// This allows "--api-key" to be used for first-time setup.
	const includeHidden = cliProvider
		? cliProvider.toLowerCase() === "command-code" && !!cliModel
		: isCommandCodeReference(cliModel);
	const availableModels = modelRegistry
		.getAll({ includeHidden })
		.filter((model) => model.provider !== "command-code" || modelRegistry.isModelInProviderScope?.(model) !== false);
	if (availableModels.length === 0) {
		return unresolvedCliModel("No models available. Check your installation or add models to models.json.");
	}
	// Build canonical provider lookup (case-insensitive), including friendly aliases.
	const providerMap = buildProviderLookup(availableModels);
	const slash = cliModel.indexOf("/");
	const prefix = slash > 0 ? cliModel.slice(0, slash).toLowerCase() : undefined;
	const provider = providerMap.get(cliProvider?.toLowerCase() ?? prefix ?? "");
	if (cliProvider && !provider) {
		return unresolvedCliModel(
			`Unknown provider "${cliProvider}". Use --list-models to see available providers/models.`,
		);
	}
	// A known provider prefix takes priority over a literal ID containing slashes.
	const inferredProvider = !cliProvider && !!provider;
	const qualified =
		inferredProvider || (prefix && (prefix === provider?.toLowerCase() || prefix === cliProvider?.toLowerCase()));
	const pattern = qualified ? cliModel.slice(slash + 1) : cliModel;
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
			return unresolvedCliModel(formatAmbiguousModelReferenceError(cliModel, matches));
		}
	}
	const candidates = provider ? availableModels.filter((m) => m.provider === provider) : availableModels;
	if (!cliModel && provider)
		return {
			model: resolveDefaultModelForProvider(provider, candidates) ?? candidates[0],
			warning: undefined,
			error: undefined,
		};
	const parsed = parseModelPattern(pattern, candidates, {
		allowInvalidThinkingLevelFallback: false,
		catalogProvider: provider,
	});
	const { model, thinkingLevel, warning } = parsed;
	if (parsed.error) return { model: undefined, warning: undefined, error: parsed.error, retired: true };
	if (model) {
		const alias =
			provider &&
			model.catalogAliases?.find(
				(name) => pattern === name || (thinkingLevel && pattern === `${name}:${thinkingLevel}`),
			);
		const detail = alias ? `Model alias "${alias}" resolves to "${formatModelRef(model)}".` : warning;
		return { model, thinkingLevel, warning: detail, error: undefined };
	}
	if (hasGrokSubscription(provider, candidates))
		return unresolvedCliModel(
			`Model "xai/${pattern}" is unavailable. Use --list-models xai to refresh your subscription catalog.`,
		);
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
		if (fallback.model) return { ...fallback, error: undefined };
	}
	// Never invent prices and capabilities for an unlisted Command Code or Antigravity ID.
	if (provider && provider !== "google-antigravity" && provider !== "command-code") {
		const fallbackModel = buildFallbackModel(provider, pattern, availableModels);
		if (fallbackModel) {
			const fallbackWarning = `Model "${pattern}" not found for provider "${provider}". Using custom model id.`;
			return { model: fallbackModel, thinkingLevel: undefined, warning: fallbackWarning, error: undefined };
		}
	}
	const display = provider ? `${provider}/${pattern}` : cliModel;
	return unresolvedCliModel(`Model "${display}" not found. Use --list-models to see available models.`);
}
/** Saved defaults and session history must agree about unavailable explicit routes. */
export function resolveSavedModel(
	provider: string | undefined,
	id: string | undefined,
	registry: Pick<ModelResolverModelSource, "find">,
) {
	if (!id) return { model: undefined, error: undefined };
	const retired = retiredDaybreakModelError(provider, id);
	if (retired) return { model: undefined, error: retired };
	const model = provider ? registry.find(provider, id) : undefined;
	if (model) return { model, error: undefined };
	const error =
		provider === "command-code"
			? `Saved model command-code/${id} is unavailable. Check your login and catalog settings or choose another model with --model.`
			: withdrawnModelError(provider, id);
	return { model: undefined, error };
}
/** A launch scope admits only its own models. Session restoration and profile pins precede the unscoped fallback. */
export function findInitialModel(
	settings: Pick<SettingsManager, "getDefaultProvider" | "getDefaultModel">,
	modelRegistry: ModelResolverModelSource,
	scope?: readonly ScopedModel[],
): { model: Model<Api> | undefined; thinkingLevel?: ThinkingLevel; error?: string } {
	const { model: saved, error } = resolveSavedModel(
		settings.getDefaultProvider(),
		settings.getDefaultModel(),
		modelRegistry,
	);
	if (error) return { model: undefined, error };
	if (scope?.length) return (saved && scope.find((item) => modelsAreEqual(item.model, saved))) ?? scope[0];
	return { model: saved ?? pickDefaultAvailableModel(modelRegistry.getAvailable()) };
}
/** The model a freshly launched child `pi` process resolves for itself, evaluated by its parent before launch. An explicit `--provider`/`--model` selection wins; otherwise the child uses the same enabled-model scope, saved default and first-available fallback its own startup uses. `undefined` means the child would resolve no model. Resource-profile model pins are not visible here; the child re-checks its own resolved model authoritatively at startup. */
export async function resolveLaunchedChildModel(options: {
	cliProvider?: string;
	cliModel?: string;
	settings: Pick<SettingsManager, "getEnabledModels" | "getDefaultProvider" | "getDefaultModel">;
	modelRegistry: ModelResolverModelSource;
}): Promise<Model<Api> | undefined> {
	const { cliProvider, cliModel, settings, modelRegistry } = options;
	if (cliProvider || cliModel) return resolveCliModel(options).model;
	const enabledModels = settings.getEnabledModels();
	const scope =
		enabledModels && enabledModels.length > 0
			? await resolveModelScopeWithDiagnostics(enabledModels, modelRegistry)
			: undefined;
	if (scope?.diagnostics.some((item) => item.type === "error")) return undefined;
	return findInitialModel(settings, modelRegistry, scope?.scopedModels).model;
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

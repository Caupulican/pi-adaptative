#!/usr/bin/env node

import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { retiredDaybreakModelError } from "../src/model-capabilities.ts";
import {
	CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL,
	CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL,
	CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
	CLOUDFLARE_WORKERS_AI_BASE_URL,
} from "../src/providers/cloudflare.ts";
import { detectOpenRouterCacheControlFormat } from "../src/providers/openrouter-cache.ts";
import {
	isAnthropicAdaptiveThinkingModel,
	isAnthropicHaiku55,
	isAnthropicOpus55,
	isAnthropicOpus56,
	isAnthropicSonnet56,
	isAnthropicTemperatureUnsupportedModel,
} from "../src/providers/anthropic-model-family.ts";
import { gemini4ArgonThinkingMetadata, isGemini3FlashModel, isGemini3ProModel, isGemini4ArgonModel, isGemma4Model } from "../src/providers/google-model-family.ts";
import type {
	AnthropicMessagesCompat,
	Api,
	KnownProvider,
	Model,
	ModelServiceTier,
	ThinkingLevel,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
} from "../src/types.ts";
import { COMMAND_CODE_PROVIDER, loadCommandCodeModels } from "./command-code-catalog.ts";
import { runModelCatalogGeneration } from "./model-catalog-generation-policy.ts";
import { replaceModelCatalogProvider } from "./model-catalog-compatibility.ts";
import { perMillionTokenRate } from "./model-catalog-pricing.ts";
import { parseOpenRouterCatalogCost, parseOpenRouterCatalogMetadata, type OpenRouterCatalogMetadata } from "./openrouter-catalog-metadata.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageRoot = join(__dirname, "..");
const committedModelCatalogPath = join(packageRoot, "src", "models.generated.ts");
// Limit publication to one existing provider while retaining the committed catalog's other sections.
const modelCatalogProvider = process.env.PI_MODEL_CATALOG_PROVIDER;

interface ModelsDevModel {
	id: string;
	name: string;
	tool_call?: boolean;
	status?: string;
	reasoning?: boolean;
	limit?: {
		context?: number;
		output?: number;
	};
	cost?: ModelsDevCost;
	modalities?: {
		input?: string[];
	};
	provider?: {
		npm?: string;
	};
}

interface ModelsDevCost {
	input?: number;
	output?: number;
	cache_read?: number;
	cache_write?: number;
	/** Context-window pricing tiers; `tier.size` is the input-token threshold above which the tier applies. */
	tiers?: (Omit<ModelsDevCost, "tiers"> & { tier?: { type?: string; size?: number } })[];
}

interface AiGatewayModel {
	id: string;
	name?: string;
	context_window?: number;
	max_tokens?: number;
	tags?: string[];
	pricing?: {
		input?: string | number;
		output?: string | number;
		input_cache_read?: string | number;
		input_cache_write?: string | number;
		input_tiers?: AiGatewayPriceTier[];
		output_tiers?: AiGatewayPriceTier[];
		input_cache_read_tiers?: AiGatewayPriceTier[];
		input_cache_write_tiers?: AiGatewayPriceTier[];
	};
}

interface AiGatewayPriceTier {
	min?: number;
	max?: number;
	cost: string | number;
}

interface OpenRouterModel {
	id: string;
	name: string;
	architecture?: { modality?: string; output_modalities?: string[] };
	supported_parameters?: string[];
	pricing?: unknown;
	context_length?: number;
	top_provider?: { max_completion_tokens?: number };
}

const COPILOT_STATIC_HEADERS = {
	"User-Agent": "GitHubCopilotChat/0.35.0",
	"Editor-Version": "vscode/1.107.0",
	"Editor-Plugin-Version": "copilot-chat/0.35.0",
	"Copilot-Integration-Id": "vscode-chat",
} as const;

const KIMI_STATIC_HEADERS = {
	"User-Agent": "KimiCLI/1.5",
} as const;

const QWEN_TOKEN_PLAN_COMPAT: OpenAICompletionsCompat = {
	thinkingFormat: "qwen",
	supportsDeveloperRole: false,
	supportsStore: false,
};
const QWEN_TOKEN_PLAN_VARIANTS = [
	{
		source: "alibaba-token-plan",
		provider: "qwen-token-plan",
		baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
	},
	{
		source: "alibaba-token-plan-cn",
		provider: "qwen-token-plan-cn",
		baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
	},
] as const;

const TOGETHER_BASE_URL = "https://api.together.ai/v1";
const TOGETHER_BASE_COMPAT: OpenAICompletionsCompat = {
	supportsStore: false,
	supportsDeveloperRole: false,
	supportsReasoningEffort: false,
	maxTokensField: "max_tokens",
	supportsStrictMode: false,
	supportsLongCacheRetention: false,
};
const TOGETHER_TOGGLE_REASONING_COMPAT: OpenAICompletionsCompat = {
	...TOGETHER_BASE_COMPAT,
	thinkingFormat: "together",
};
const TOGETHER_REASONING_EFFORT_COMPAT: OpenAICompletionsCompat = {
	...TOGETHER_BASE_COMPAT,
	supportsReasoningEffort: true,
	thinkingFormat: "openai",
};
const TOGETHER_TOGGLE_REASONING_EFFORT_COMPAT: OpenAICompletionsCompat = {
	...TOGETHER_TOGGLE_REASONING_COMPAT,
	supportsReasoningEffort: true,
};
const TOGETHER_REASONING_ONLY_MODELS = new Set([
	"deepseek-ai/DeepSeek-R1",
	"MiniMaxAI/MiniMax-M2.5",
	"MiniMaxAI/MiniMax-M2.7",
]);
const TOGETHER_REASONING_EFFORT_MODELS = new Set(["openai/gpt-oss-20b", "openai/gpt-oss-120b"]);
const TOGETHER_TOGGLE_REASONING_EFFORT_MODELS = new Set(["deepseek-ai/DeepSeek-V4-Pro"]);
const TOGETHER_FIXED_REASONING_LEVEL_MAP = {
	off: null,
	minimal: null,
	low: null,
	medium: null,
} as const;
const TOGETHER_REASONING_EFFORT_LEVEL_MAP = {
	off: null,
	minimal: null,
} as const;
const TOGETHER_DEEPSEEK_V4_THINKING_LEVEL_MAP = {
	minimal: null,
	low: null,
	medium: null,
	high: "high",
	xhigh: null,
} as const;
const TOGETHER_TOGGLE_REASONING_LEVEL_MAP = {
	minimal: null,
	low: null,
	medium: null,
} as const;

const AI_GATEWAY_MODELS_URL = "https://ai-gateway.vercel.sh/v1";
const AI_GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh";
// Sakana Fugu reference facts:
// - Codex/Fugu config uses base_url=https://api.sakana.ai/v1, env_key=SAKANA_API_KEY, wire_api=responses.
// - configs/files/fugu.json lists fugu and fugu-ultra with 1M context, image input, 10K truncation, and high/xhigh reasoning only.
// - Fugu Ultra standard pricing comes from https://console.sakana.ai/pricing; high-context tiering is applied at usage time.
const FUGU_BASE_URL = "https://api.sakana.ai/v1";
const FUGU_RESPONSES_COMPAT: OpenAIResponsesCompat = {
	supportsLongCacheRetention: false,
};
const FUGU_THINKING_LEVEL_MAP = {
	off: null,
	minimal: null,
	low: null,
	medium: null,
	high: "high",
	xhigh: "xhigh",
} as const;
const FUGU_MODELS: Model<"openai-responses">[] = [
	{
		id: "fugu",
		name: "Fugu",
		api: "openai-responses",
		provider: "fugu",
		baseUrl: FUGU_BASE_URL,
		compat: FUGU_RESPONSES_COMPAT,
		reasoning: true,
		thinkingLevelMap: FUGU_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		},
		contextWindow: 1_000_000,
		autoCompactionTriggerTokens: 272_000,
		maxTokens: 10_000,
	},
	{
		id: "fugu-ultra",
		name: "Fugu Ultra",
		api: "openai-responses",
		provider: "fugu",
		baseUrl: FUGU_BASE_URL,
		compat: FUGU_RESPONSES_COMPAT,
		reasoning: true,
		thinkingLevelMap: FUGU_THINKING_LEVEL_MAP,
		input: ["text", "image"],
		cost: {
			input: 5,
			output: 30,
			cacheRead: 0.5,
			cacheWrite: 0,
		},
		contextWindow: 1_000_000,
		autoCompactionTriggerTokens: 272_000,
		maxTokens: 10_000,
	},
];
const TYPESAFE_BASE_URL = "https://api.typesafe.ai/v1/systemone";
const TYPESAFE_MODELS: Model<"openai-completions">[] = [
	{ id: "jev-1.13.0", name: "Jev 1.13" },
	{ id: "jev-latest", name: "Jev Latest" },
	{ id: "jev-preview", name: "Jev Preview" },
	{ id: "jev-1.14.0", name: "Jev 1.14" },
].map((identity) => ({
	...identity,
	api: "openai-completions",
	provider: "typesafe",
	kind: "judge",
	baseUrl: TYPESAFE_BASE_URL,
	reasoning: false,
	input: ["text", "image"],
	// https://docs.typesafe.ai/models: $0.042/M input tokens (images included), output free.
	cost: { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_000,
	maxTokens: 4096,
}));
const ZAI_TOOL_STREAM_UNSUPPORTED_MODELS = new Set(["glm-4.5", "glm-4.5-air", "glm-4.5-flash", "glm-4.5v"]);
const EAGER_TOOL_INPUT_STREAMING_UNSUPPORTED_ANTHROPIC_MODELS = new Set([
	"github-copilot:claude-haiku-4.5",
	"github-copilot:claude-sonnet-4",
	"github-copilot:claude-sonnet-4.5",
]);
const BEDROCK_INFERENCE_PROFILE_ONLY_MODEL_IDS = new Set(["anthropic.claude-opus-5"]);

function normalizeCloudflareAnthropicModelId(modelId: string): string {
	// Cloudflare's Anthropic passthrough accepts Anthropic's native hyphenated
	// IDs, while models.dev currently publishes dotted display aliases.
	return modelId.replace(/^(claude-(?:haiku|opus|sonnet)-\d+)\.(\d+)(?=-|$)/, "$1-$2");
}

const DEEPSEEK_V4_THINKING_LEVEL_MAP = {
	minimal: null,
	low: null,
	medium: null,
	high: "high",
	xhigh: "max",
} as const;

const OPENAI_RESPONSES_NONE_REASONING_MODELS = new Set([
	"gpt-5.1",
	"gpt-5.2",
	"gpt-5.3-codex",
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.4-nano",
	"gpt-5.5",
	"gpt-5.6",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
	"gpt-6-astra",
]);
const XAI_RESPONSES_MODEL_IDS = new Set(["grok-4.5", "grok-4.6", "grok-4.7", "grok-4.7-build-fast"]);
const XAI_BUILTIN_EXCLUDED_MODEL_IDS = new Set([
	"grok-3",
	"grok-3-fast",
	"grok-4.20-0309-non-reasoning",
	"grok-4.20-0309-reasoning",
	"grok-code-fast-1",
	"grok-4.3",
	"grok-build-0.1",
]);
const XAI_RESPONSES_COMPAT: OpenAIResponsesCompat = {
	supportsLongCacheRetention: false,
};

type ModelCost = Model<Api>["cost"];

function roundCost(value: number): number {
	return Number(value.toFixed(6));
}

/**
 * models.dev cost record → catalog cost. Context tiers (`tier.type === "context"`) become
 * `cost.tiers`, which `calculateCost` applies request-wide once the total input exceeds the
 * tier's threshold; a record without tiers keeps the flat shape.
 */
function getModelsDevCost(cost: ModelsDevCost | undefined): ModelCost {
	const tiers = (cost?.tiers ?? []).flatMap((tier) => {
		const context = tier.tier;
		if (context?.type !== "context" || context.size === undefined) return [];
		return [
			{
				inputTokensAbove: context.size,
				input: tier.input || 0,
				output: tier.output || 0,
				cacheRead: tier.cache_read || 0,
				cacheWrite: tier.cache_write || 0,
			},
		];
	});
	return {
		input: cost?.input || 0,
		output: cost?.output || 0,
		cacheRead: cost?.cache_read || 0,
		cacheWrite: cost?.cache_write || 0,
		...(tiers.length > 0 ? { tiers } : {}),
	};
}

function* toolModels(models?: Record<string, ModelsDevModel>) {
	for (const entry of Object.entries(models ?? {})) {
		if (entry[1].tool_call === true) yield entry;
	}
}

function modelFields(id: string, model: ModelsDevModel): Pick<Model<Api>, "id" | "name" | "reasoning" | "input" | "cost" | "contextWindow" | "maxTokens"> {
	return {
		id,
		name: model.name || id,
		reasoning: model.reasoning === true,
		input: model.modalities?.input?.includes("image") ? ["text", "image"] : ["text"],
		cost: getModelsDevCost(model.cost),
		contextWindow: model.limit?.context || 4096,
		maxTokens: model.limit?.output || 4096,
	};
}

// OpenAI bills a GPT-5.4/5.5/5.6 request whose total input exceeds 272k tokens at the
// long-context rate for the whole request: input, cache read and cache write ×2, output ×1.5.
// models.dev publishes the same tier; this helper only backs the fallback entries used while
// the catalogue lags a launch.
const OPENAI_LONG_CONTEXT_INPUT_THRESHOLD = 272_000;
/** One model of Codex's catalogue, as scripts/sync-codex-models.ts keeps it. */
interface CodexCatalogueModel {
	slug: string;
	display_name: string;
	visibility: string;
	priority: number;
	minimal_client_version?: string;
	context_window: number;
	input_modalities: string[];
	default_reasoning_level?: ThinkingLevel;
	supported_reasoning_levels: string[];
	multi_agent_reasoning_effort?: string;
	use_responses_lite?: boolean;
	supported_in_api: boolean;
	service_tiers?: readonly ModelServiceTier[];
	default_service_tier?: string | null;
}

/**
 * A Codex model's reasoning levels as Codex drives them: a level Codex does not offer is unsupported,
 * and Ultra is local orchestration intent sent as the model's multi-agent effort, else max, else its
 * highest other level (codex-rs ModelInfo::resolve_reasoning_effort).
 */
function codexThinkingLevelMap(entry: CodexCatalogueModel): NonNullable<Model<Api>["thinkingLevelMap"]> {
	const levels = new Set(entry.supported_reasoning_levels);
	const map: NonNullable<Model<Api>["thinkingLevelMap"]> = { off: levels.has("none") ? "none" : null };
	for (const level of ["minimal", "low", "medium", "high"] as const) {
		if (!levels.has(level)) map[level] = null;
		else if (level === "minimal") map.minimal = "minimal";
	}
	for (const level of ["xhigh", "max"] as const) {
		if (levels.has(level)) map[level] = level;
	}
	if (levels.has("ultra")) {
		const others = entry.supported_reasoning_levels.filter((level) => level !== "ultra" && level !== "persistent");
		map.ultra = entry.multi_agent_reasoning_effort ?? (levels.has("max") ? "max" : others.at(-1) ?? "medium");
	}
	// Codex keeps the explicit local mode and sends its distinct Responses wire effort.
	if (levels.has("persistent")) map.persistent = "disabled";
	return map;
}

function withOpenAiLongContextTier(cost: ModelCost): ModelCost {
	return {
		...cost,
		tiers: [
			{
				inputTokensAbove: OPENAI_LONG_CONTEXT_INPUT_THRESHOLD,
				input: roundCost(cost.input * 2),
				output: roundCost(cost.output * 1.5),
				cacheRead: roundCost(cost.cacheRead * 2),
				cacheWrite: roundCost(cost.cacheWrite * 2),
			},
		],
	};
}

function mergeThinkingLevelMap(model: Model<any>, map: NonNullable<Model<any>["thinkingLevelMap"]>): void {
	model.thinkingLevelMap = { ...model.thinkingLevelMap, ...map };
}

function togetherReasoning(modelId: string, reasoning: boolean): Pick<Model<"openai-completions">, "compat" | "thinkingLevelMap"> {
	if (!reasoning) return { compat: TOGETHER_BASE_COMPAT };
	if (TOGETHER_REASONING_EFFORT_MODELS.has(modelId))
		return { compat: TOGETHER_REASONING_EFFORT_COMPAT, thinkingLevelMap: { ...TOGETHER_REASONING_EFFORT_LEVEL_MAP } };
	if (TOGETHER_TOGGLE_REASONING_EFFORT_MODELS.has(modelId))
		return { compat: TOGETHER_TOGGLE_REASONING_EFFORT_COMPAT, thinkingLevelMap: { ...TOGETHER_DEEPSEEK_V4_THINKING_LEVEL_MAP } };
	if (TOGETHER_REASONING_ONLY_MODELS.has(modelId))
		return { compat: TOGETHER_BASE_COMPAT, thinkingLevelMap: { ...TOGETHER_FIXED_REASONING_LEVEL_MAP } };
	return { compat: TOGETHER_TOGGLE_REASONING_COMPAT, thinkingLevelMap: { ...TOGETHER_TOGGLE_REASONING_LEVEL_MAP } };
}

function supportsOpenAiXhigh(modelId: string): boolean {
	return (
		modelId.includes("gpt-5.2") ||
		modelId.includes("gpt-5.3") ||
		modelId.includes("gpt-5.4") ||
		modelId.includes("gpt-5.5") ||
		modelId.includes("gpt-5.6") ||
		isOpenAiGpt6(modelId)
	);
}

function isOpenAiGpt56(modelId: string): boolean {
	return modelId.includes("gpt-5.6");
}

/** GPT-6 (Astra first, 2026-09-03 in Codex's bundled catalogue): the Responses Lite family continues. */
function isOpenAiGpt6(modelId: string): boolean {
	return /(?:^|[^0-9.])gpt-6(?:[.-]|$)/u.test(modelId);
}

function isOpenAiGpt5Or6(modelId: string): boolean {
	return modelId.startsWith("gpt-5") || isOpenAiGpt6(modelId);
}

function isOpenAiResponsesLiteFamily(modelId: string): boolean {
	return isOpenAiGpt56(modelId) || isOpenAiGpt6(modelId);
}

function supportsUltraThinkingAlias(model: Model<Api>): boolean {
	return (
		model.provider === "openai" &&
		(model.id === "gpt-5.6" || model.id.includes("gpt-5.6-sol") || model.id.includes("gpt-5.6-terra"))
	);
}

function isGoogleThinkingApi(model: Model<any>): boolean {
	return model.api === "google-generative-ai" || model.api === "google-vertex";
}

function mergeAnthropicMessagesCompat(model: Model<Api>, compat: AnthropicMessagesCompat): void {
	model.compat = { ...(model.compat as AnthropicMessagesCompat | undefined), ...compat };
}

function applyThinkingLevelMetadata(model: Model<any>, modelId = model.id): void {
	const isGpt5Or6 = isOpenAiGpt5Or6(modelId);
	if (
		(model.api === "openai-responses" || model.api === "azure-openai-responses") &&
		isGpt5Or6
	) {
		mergeThinkingLevelMap(model, { off: null });
	}
	if (model.provider === "github-copilot" && isGpt5Or6) {
		mergeThinkingLevelMap(model, { minimal: "low" });
	}
	if (
		model.api === "openai-responses" &&
		model.provider === "openai" &&
		OPENAI_RESPONSES_NONE_REASONING_MODELS.has(modelId)
	) {
		mergeThinkingLevelMap(model, { off: "none" });
	}
	if (model.provider === "xai" && model.api === "openai-responses") {
		// Reasoning cannot be disabled. Unspecified effort is high (xAI + Grok CLI).
		// xhigh is grok-4.6 and grok-4.7; grok-4.5 treats an unsupported xhigh request as high.
		mergeThinkingLevelMap(model, { off: null, minimal: null });
		if (modelId !== "grok-4.5") {
			mergeThinkingLevelMap(model, { xhigh: "xhigh" });
		}
		model.defaultThinkingLevel = "high";
	}
	if (supportsOpenAiXhigh(modelId)) {
		mergeThinkingLevelMap(model, { xhigh: "xhigh" });
	}
	if (isOpenAiResponsesLiteFamily(modelId)) {
		mergeThinkingLevelMap(model, { max: "max" });
	}
	if (supportsUltraThinkingAlias(model)) {
		// Ultra is a UI reasoning label; supported GPT-5.6 variants receive max on the wire.
		mergeThinkingLevelMap(model, { ultra: "max" });
	}
	if (model.provider === "openai" && modelId === "gpt-5.5") {
		mergeThinkingLevelMap(model, { minimal: null });
	}
	if (model.provider === "openai" && isOpenAiResponsesLiteFamily(modelId)) {
		mergeThinkingLevelMap(model, { minimal: null });
	}
	if (modelId.endsWith("gpt-5.5-pro")) {
		mergeThinkingLevelMap(model, { off: null, minimal: null, low: null });
	}
	// Anthropic adaptive-thinking effort support:
	// - max is available on all adaptive-thinking Claude models.
	// - xhigh is available on Opus 4.7/4.8/5, Sonnet 5, Haiku 5.5, and Fable 5.
	if (
		modelId.includes("opus-4-6") ||
		modelId.includes("opus-4.6") ||
		modelId.includes("sonnet-4-6") ||
		modelId.includes("sonnet-4.6")
	) {
		mergeThinkingLevelMap(model, { max: "max" });
	}
	if (
		modelId.includes("opus-4-7") ||
		modelId.includes("opus-4.7") ||
		modelId.includes("opus-4-8") ||
		modelId.includes("opus-4.8") ||
		modelId.includes("opus-5") ||
		modelId.includes("opus.5") ||
		modelId.includes("sonnet-5") ||
		modelId.includes("sonnet.5") ||
		isAnthropicHaiku55(modelId)
	) {
		mergeThinkingLevelMap(model, { xhigh: "xhigh", max: "max" });
	}
	if (isAnthropicHaiku55(modelId) || isAnthropicOpus55(modelId) || isAnthropicOpus56(modelId) || isAnthropicSonnet56(modelId)) {
		model.defaultThinkingLevel = "medium";
	}
	if (isAnthropicOpus55(modelId) || isAnthropicOpus56(modelId) || isAnthropicSonnet56(modelId)) {
		mergeThinkingLevelMap(model, { off: null });
	}
	if (modelId.includes("fable-5")) {
		mergeThinkingLevelMap(model, { off: null, xhigh: "xhigh", max: "max" });
	}
	if (model.api === "anthropic-messages" && isAnthropicAdaptiveThinkingModel(modelId)) {
		mergeAnthropicMessagesCompat(model, { forceAdaptiveThinking: true });
	}
	if (model.api === "anthropic-messages" && isAnthropicTemperatureUnsupportedModel(modelId)) {
		mergeAnthropicMessagesCompat(model, { supportsTemperature: false });
	}
	if (model.api === "openai-completions" && modelId.includes("deepseek-v4")) {
		mergeThinkingLevelMap(
			model,
			model.provider === "openrouter"
				? { ...DEEPSEEK_V4_THINKING_LEVEL_MAP, xhigh: "xhigh" }
				: DEEPSEEK_V4_THINKING_LEVEL_MAP,
		);
	}
	if (isGoogleThinkingApi(model) && isGemini3ProModel(modelId)) {
		mergeThinkingLevelMap(model, { off: null, minimal: null, low: "LOW", medium: null, high: "HIGH" });
	}
	if (isGoogleThinkingApi(model) && isGemini3FlashModel(modelId)) {
		mergeThinkingLevelMap(model, { off: null });
	}
	if (isGoogleThinkingApi(model) && isGemma4Model(modelId)) {
		mergeThinkingLevelMap(model, { off: null, minimal: "MINIMAL", low: null, medium: null, high: "HIGH" });
	}
	if (isGemini4ArgonModel(modelId)) {
		const metadata = gemini4ArgonThinkingMetadata(isGoogleThinkingApi(model));
		mergeThinkingLevelMap(model, metadata.thinkingLevelMap!);
		model.defaultThinkingLevel = metadata.defaultThinkingLevel;
	}
	if (model.provider === "groq" && modelId === "qwen/qwen3.6-27b") {
		mergeThinkingLevelMap(model, { minimal: null, low: null, medium: null, high: "default" });
	}
	if (model.provider === "openai-codex" && supportsOpenAiXhigh(modelId)) {
		mergeThinkingLevelMap(model, { minimal: "low" });
	}
	if (model.provider === "openai-codex" && isOpenAiResponsesLiteFamily(modelId)) {
		mergeThinkingLevelMap(model, { off: null, minimal: null });
	}
	if (model.provider === "openrouter" && modelId === "stealth/ox-alpha") {
		// Ox Alpha accepts OpenRouter's maximum reasoning effort. Keep this explicit so the
		// catalog capability gate exposes --thinking max instead of silently clamping to high.
		// Reasoning is mandatory: {effort:"none"} 400s. Mark off unsupported so the provider
		// omits the reasoning param instead of defaulting to none.
		// Native OpenAI tools return empty completions with native_finish_reason network_error;
		// default to the text tool-call protocol so tools are primed in-prompt instead of on the wire.
		mergeThinkingLevelMap(model, { off: null, max: "max" });
		model.textToolCallProtocol = true;
	}
	if (model.provider === "openrouter" && modelId.startsWith("inception/mercury-2")) {
		// Mercury 2 in instant mode (reasoning_effort: "none") disables tool calling.
		// Mark "off" unsupported so the openai-completions provider omits the reasoning param
		// instead of defaulting to {reasoning:{effort:"none"}} (see openai-completions.ts:575).
		// Pi's low/medium/high pass through verbatim; OpenRouter normalizes to Mercury's vocabulary.
		mergeThinkingLevelMap(model, { off: null });
	}
	if (model.provider === "opencode-go" && modelId === "kimi-k3") {
		// OpenCode Go exposes Kimi K3 thinking as on/off, not distinct effort tiers.
		mergeThinkingLevelMap(model, { minimal: null, low: null, medium: null });
	}
	if (model.provider === "opencode" && modelId === "grok-build-0.1") {
		// OpenCode Zen Grok Build reasons by default but rejects explicit reasoningEffort.
		mergeThinkingLevelMap(model, { off: null, minimal: null, low: null, medium: null });
	}
}

function getAnthropicMessagesCompat(provider: string, modelId: string): AnthropicMessagesCompat | undefined {
	const compat: AnthropicMessagesCompat = {};
	if (EAGER_TOOL_INPUT_STREAMING_UNSUPPORTED_ANTHROPIC_MODELS.has(`${provider}:${modelId}`)) {
		compat.supportsEagerToolInputStreaming = false;
	}
	if (provider === "xiaomi" || provider.startsWith("xiaomi-token-plan-")) {
		compat.allowEmptySignature = true;
	}
	return Object.keys(compat).length > 0 ? compat : undefined;
}

function getBedrockBaseUrl(modelId: string): string {
	return modelId.startsWith("eu.")
		? "https://bedrock-runtime.eu-central-1.amazonaws.com"
		: "https://bedrock-runtime.us-east-1.amazonaws.com";
}

// Published catalogs use the same public feed for everyone. Local provider credentials belong to requests only.
async function fetchModelCatalogResponse(url: string): Promise<Response> {
	const response = await fetch(url);
	if (!response.ok) {
		throw new Error(`Model catalog request failed (${response.status}): ${url}`);
	}
	return response;
}

async function fetchOpenRouterModels(): Promise<{
	models: Model<"openai-completions">[];
	metadata: Map<string, OpenRouterCatalogMetadata>;
}> {
	try {
		console.log("Fetching models from OpenRouter API...");
		const response = await fetchModelCatalogResponse("https://openrouter.ai/api/v1/models?output_modalities=all");
		const data = await response.json() as { data: OpenRouterModel[] };

		const models: Model<"openai-completions">[] = [];
		const metadata = new Map<string, OpenRouterCatalogMetadata>();

		for (const model of data.data) {
			const isDecisionModel = model.architecture?.output_modalities?.includes("decisions");
			// Include models that support tools or specialized decisions models
			if (!model.supported_parameters?.includes("tools") && !isDecisionModel) continue;

			// Parse provider from model ID
			const provider: KnownProvider = "openrouter";
			const modelKey = model.id;

			// Parse input modalities
			const input: ("text" | "image")[] = ["text"];
			if (model.architecture?.modality?.includes("image")) {
				input.push("image");
			}

			const normalizedModel: Model<"openai-completions"> = {
				id: modelKey,
				name: model.name,
				api: "openai-completions",
				baseUrl: "https://openrouter.ai/api/v1",
				provider,
				...(isDecisionModel ? { kind: "judge" as const } : {}),
				reasoning: model.supported_parameters?.includes("reasoning") || false,
				input,
				...parseOpenRouterCatalogCost(model.pricing, "text"),
				contextWindow: model.context_length || 4096,
				maxTokens: model.top_provider?.max_completion_tokens || 4096,
			};
			const catalogMetadata = parseOpenRouterCatalogMetadata(model);
			models.push(normalizedModel);
			metadata.set(normalizedModel.id, catalogMetadata);

			// If OpenRouter assigns a tilde prefix alias (e.g. ~typesafe/jev-latest), also index without tilde
			if (model.id.startsWith("~")) {
				const aliasId = model.id.slice(1);
				models.push({ ...normalizedModel, id: aliasId });
				if (!metadata.has(aliasId)) {
					metadata.set(aliasId, catalogMetadata);
				}
			}
		}

		console.log(`Fetched ${models.length} catalog models from OpenRouter`);
		return { models, metadata };
	} catch (error) {
		throw new Error("Failed to fetch OpenRouter models", { cause: error });
	}
}

async function fetchAiGatewayModels(): Promise<Model<any>[]> {
	try {
		console.log("Fetching models from Vercel AI Gateway API...");
		const response = await fetchModelCatalogResponse(`${AI_GATEWAY_MODELS_URL}/models`);
		const data = await response.json() as { data?: AiGatewayModel[] };
		const models: Model<any>[] = [];

		const perMillionRate = (value: unknown): number => {
			const rate = perMillionTokenRate(value, "Vercel AI Gateway") ?? 0;
			if (rate < 0) throw new Error("Invalid Vercel AI Gateway price");
			return rate;
		};

		const items = Array.isArray(data.data) ? (data.data as AiGatewayModel[]) : [];
		for (const model of items) {
			const tags = Array.isArray(model.tags) ? model.tags : [];
			// Only include models that support tools
			if (!tags.includes("tool-use")) continue;

			const input: ("text" | "image")[] = ["text"];
			if (tags.includes("vision")) {
				input.push("image");
			}

			const cost: Model<Api>["cost"] = {
				input: perMillionRate(model.pricing?.input),
				output: perMillionRate(model.pricing?.output),
				cacheRead: perMillionRate(model.pricing?.input_cache_read),
				cacheWrite: perMillionRate(model.pricing?.input_cache_write),
			};
			const tierRates = new Map<number, NonNullable<Model<Api>["cost"]["tiers"]>[number]>();
			for (const [field, target] of [
				["input_tiers", "input"],
				["output_tiers", "output"],
				["input_cache_read_tiers", "cacheRead"],
				["input_cache_write_tiers", "cacheWrite"],
			] as const) {
				for (const tier of model.pricing?.[field] ?? []) {
					const minimum = tier.min ?? 0;
					if (!Number.isSafeInteger(minimum) || minimum < 0) {
						throw new Error(`Invalid Vercel AI Gateway ${field} threshold for ${model.id}`);
					}
					if (tier.cost == null) throw new Error(`Missing Vercel AI Gateway ${field} price for ${model.id}`);
					const rate = perMillionRate(tier.cost);
					if (minimum === 0) {
						cost[target] = rate;
						continue;
					}
					const threshold = minimum - 1;
					const rates = tierRates.get(threshold) ?? { inputTokensAbove: threshold };
					rates[target] = rate;
					tierRates.set(threshold, rates);
				}
			}
			const tiers = [...tierRates.values()].sort((left, right) => left.inputTokensAbove - right.inputTokensAbove);
			const inheritedRates = { ...cost };
			for (const tier of tiers) {
				Object.assign(inheritedRates, tier);
				Object.assign(tier, inheritedRates);
			}

			models.push({
				id: model.id,
				name: model.name || model.id,
				api: "anthropic-messages",
				baseUrl: AI_GATEWAY_BASE_URL,
				provider: "vercel-ai-gateway",
				reasoning: tags.includes("reasoning"),
				input,
				cost: { ...cost, ...(tiers.length > 0 ? { tiers } : {}) },
				contextWindow: model.context_window || 4096,
				maxTokens: model.max_tokens || 4096,
			});
		}

		console.log(`Fetched ${models.length} tool-capable models from Vercel AI Gateway`);
		return models;
	} catch (error) {
		throw new Error("Failed to fetch Vercel AI Gateway models", { cause: error });
	}
}

export async function loadModelsDevData(): Promise<Model<Api>[]> {
	try {
		console.log("Fetching models from models.dev API...");
		const response = await fetchModelCatalogResponse("https://models.dev/api.json");
		const data = await response.json() as Record<string, { models?: Record<string, ModelsDevModel> }>;

		const models: Model<Api>[] = [];
		function addProvider(endpoint: Pick<Model<Api>, "api" | "provider" | "baseUrl" | "compat">, source: string = endpoint.provider) {
			for (const [id, model] of toolModels(data[source]?.models)) {
				models.push({ ...modelFields(id, model), ...endpoint });
			}
		}

		for (const [id, model] of toolModels(data["amazon-bedrock"]?.models)) {
			if (BEDROCK_INFERENCE_PROFILE_ONLY_MODEL_IDS.has(id)) continue;
			if (id.startsWith("ai21.jamba")) continue; // Tool streaming is unavailable.
			if (id.startsWith("mistral.mistral-7b-instruct-v0")) continue; // No system messages.
			models.push({
				...modelFields(id, model),
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				baseUrl: getBedrockBaseUrl(id),
			});
		}

		for (const [provider, api, baseUrl] of [
			["anthropic", "anthropic-messages", "https://api.anthropic.com"],
			["google", "google-generative-ai", "https://generativelanguage.googleapis.com/v1beta"],
			["openai", "openai-responses", "https://api.openai.com/v1"],
			["groq", "openai-completions", "https://api.groq.com/openai/v1"],
			["cerebras", "openai-completions", "https://api.cerebras.ai/v1"],
		] as const) {
			addProvider({ api, provider, baseUrl });
		}
		addProvider({
			provider: "cloudflare-workers-ai",
			api: "openai-completions",
			baseUrl: CLOUDFLARE_WORKERS_AI_BASE_URL,
			compat: { sendSessionAffinityHeaders: true },
		});

		// Process Cloudflare AI Gateway models
		for (const [prefixedId, m] of toolModels(data["cloudflare-ai-gateway"]?.models)) {
			const slashIdx = prefixedId.indexOf("/");
			if (slashIdx === -1) continue;
			const upstream = prefixedId.slice(0, slashIdx);
			const nativeId = prefixedId.slice(slashIdx + 1);

			let api: "anthropic-messages" | "openai-completions" | "openai-responses";
			let baseUrl: string;
			let id: string;
			if (upstream === "openai") {
				api = "openai-responses";
				baseUrl = CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL;
				id = nativeId;
			} else if (upstream === "anthropic") {
				api = "anthropic-messages";
				baseUrl = CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL;
				id = normalizeCloudflareAnthropicModelId(nativeId);
			} else if (upstream === "workers-ai") {
				api = "openai-completions";
				baseUrl = CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL;
				id = prefixedId;
			} else {
				continue;
			}

			// workers-ai/* through the gateway forwards x-session-affinity to
			// the underlying Workers AI runtime for prefix-cache routing.
			const compat = upstream === "workers-ai" ? { sendSessionAffinityHeaders: true } : undefined;

			models.push({
				...modelFields(id, m),
				api,
				provider: "cloudflare-ai-gateway",
				baseUrl,
				...(compat ? { compat } : {}),
			});
		}

		for (const [modelId, m] of toolModels(data.xai?.models)) {
			if (XAI_BUILTIN_EXCLUDED_MODEL_IDS.has(modelId)) continue;
			const useResponsesApi = XAI_RESPONSES_MODEL_IDS.has(modelId);

			models.push({
				...modelFields(modelId, m),
				api: useResponsesApi ? "openai-responses" : "openai-completions",
				provider: "xai",
				baseUrl: "https://api.x.ai/v1",
				...(useResponsesApi ? { compat: { ...XAI_RESPONSES_COMPAT } } : {}),
			});
		}

		for (const [modelId, m] of toolModels(data["zai-coding-plan"]?.models)) {
			models.push({
				...modelFields(modelId, m),
				api: "openai-completions",
				provider: "zai",
				baseUrl: "https://api.z.ai/api/coding/paas/v4",
				compat: {
					supportsDeveloperRole: false,
					thinkingFormat: "zai",
					...(!ZAI_TOOL_STREAM_UNSUPPORTED_MODELS.has(modelId) ? { zaiToolStream: true } : {}),
				},
			});
		}

		addProvider({
			provider: "mistral",
			api: "mistral-conversations",
			baseUrl: "https://api.mistral.ai",
		});
		addProvider({
			provider: "huggingface",
			api: "openai-completions",
			baseUrl: "https://router.huggingface.co/v1",
			compat: { supportsDeveloperRole: false },
		});
		// Fireworks handles prompt caching automatically and rejects explicit tool cache controls.
		addProvider({
			provider: "fireworks",
			api: "anthropic-messages",
			baseUrl: "https://api.fireworks.ai/inference",
			compat: {
				sendSessionAffinityHeaders: true,
				supportsEagerToolInputStreaming: false,
				supportsCacheControlOnTools: false,
				supportsLongCacheRetention: false,
			},
		}, "fireworks-ai");

		// Process Together AI models
		const togetherProvider = data.together ?? data.togetherai ?? data["together-ai"];
		for (const [modelId, m] of toolModels(togetherProvider?.models)) {
			if (m.status === "deprecated") continue;

			const fields = modelFields(modelId, m);
			models.push({
				...fields,
				api: "openai-completions",
				provider: "together",
				baseUrl: TOGETHER_BASE_URL,
				...togetherReasoning(modelId, fields.reasoning),
			});
		}

		// Process OpenCode models (Zen and Go)
		// API mapping based on provider.npm field:
		// - @ai-sdk/openai → openai-responses
		// - @ai-sdk/anthropic → anthropic-messages
		// - @ai-sdk/google → google-generative-ai
		// - null/undefined/@ai-sdk/openai-compatible → openai-completions
		const opencodeVariants = [
			{ key: "opencode", provider: "opencode", basePath: "https://opencode.ai/zen" },
			{ key: "opencode-go", provider: "opencode-go", basePath: "https://opencode.ai/zen/go" },
		] as const;

		for (const variant of opencodeVariants) {
			for (const [modelId, m] of toolModels(data[variant.key]?.models)) {
				if (m.status === "deprecated") continue;

				const npm = m.provider?.npm;
				let api: Api;
				let baseUrl: string;
				let compat: OpenAICompletionsCompat | OpenAIResponsesCompat | undefined;

				if (npm === "@ai-sdk/openai") {
					api = "openai-responses";
					baseUrl = `${variant.basePath}/v1`;
					compat = { sessionAffinityFormat: "openai-nosession" };
				} else if (npm === "@ai-sdk/anthropic") {
					api = "anthropic-messages";
					// Anthropic SDK appends /v1/messages to baseURL
					baseUrl = variant.basePath;
				} else if (npm === "@ai-sdk/google") {
					api = "google-generative-ai";
					baseUrl = `${variant.basePath}/v1`;
				} else if (npm === "@ai-sdk/alibaba") {
					api = "openai-completions";
					baseUrl = `${variant.basePath}/v1`;
					compat = { cacheControlFormat: "anthropic" };
				} else {
					// null, undefined, or @ai-sdk/openai-compatible
					api = "openai-completions";
					baseUrl = `${variant.basePath}/v1`;
				}

				if (variant.provider === "opencode" && modelId === "grok-build-0.1") {
					compat = { ...(compat ?? {}), supportsReasoningEffort: false };
				}

				if (
					(variant.provider === "opencode" || variant.provider === "opencode-go") &&
					(modelId === "kimi-k2.6" || modelId === "kimi-k3")
				) {
					// OpenCode Kimi models accept Anthropic-style thinking objects
					// and reject string thinking values or combined reasoning_effort.
					compat = { ...(compat ?? {}), thinkingFormat: "deepseek", supportsReasoningEffort: false };
				}

				// Fix known mismatches between models.dev npm data and actual
				// OpenCode Go endpoint behaviour. models.dev reports these models
				// as @ai-sdk/anthropic, but the OpenCode Go endpoints either don't
				// accept Anthropic SDK auth (MiniMax M2.7) or are served through
				// the OpenAI-compatible /v1/chat/completions path (Qwen 3.5/3.6).
				// Switch them to openai-completions so requests use Bearer auth
				// and the standard /v1/chat/completions endpoint.
				if (variant.provider === "opencode-go") {
					if (modelId === "minimax-m2.7") {
						api = "openai-completions";
						baseUrl = `${variant.basePath}/v1`;
					}
					if (modelId === "qwen3.5-plus" || modelId === "qwen3.6-plus") {
						api = "openai-completions";
						baseUrl = `${variant.basePath}/v1`;
						// Qwen/DashScope uses enable_thinking at the top level.
						compat = { ...(compat ?? {}), thinkingFormat: "qwen" };
					}
				}

				models.push({
					...modelFields(modelId, m),
					api,
					provider: variant.provider,
					baseUrl,
					...(compat ? { compat } : {}),
				});
			}
		}

		// Process GitHub Copilot models
		for (const [modelId, m] of toolModels(data["github-copilot"]?.models)) {
			if (m.status === "deprecated") continue;

			// Claude 4.x and 5.x models route to Anthropic Messages API.
			const isCopilotClaude = /^claude-(fable|haiku|sonnet|opus)-[45]([.-]|$)/.test(modelId);
			// GPT-5/6, OSWE, and MAI-Code models use the Responses endpoint.
			const needsResponsesApi =
				isOpenAiGpt5Or6(modelId) || modelId.startsWith("oswe") || modelId.startsWith("mai-");

			const api: Api = isCopilotClaude
				? "anthropic-messages"
				: needsResponsesApi
					? "openai-responses"
					: "openai-completions";

			const anthropicCompat =
				api === "anthropic-messages" ? getAnthropicMessagesCompat("github-copilot", modelId) : undefined;

			models.push({
				...modelFields(modelId, m),
				api,
				provider: "github-copilot",
				baseUrl: "https://api.individual.githubcopilot.com",
				contextWindow: m.limit?.context || 128000,
				maxTokens: m.limit?.output || 8192,
				headers: { ...COPILOT_STATIC_HEADERS },
				...(anthropicCompat ? { compat: anthropicCompat } : {}),
				// compat only applies to openai-completions
				...(api === "openai-completions" ? {
					compat: {
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsReasoningEffort: false,
					},
				} : {}),
			});
		}

		// Process MiniMax models
		const minimaxVariants = [
			{ provider: "minimax", baseUrl: "https://api.minimax.io/anthropic" },
			{ provider: "minimax-cn", baseUrl: "https://api.minimaxi.com/anthropic" },
		] as const;

		for (const { provider, baseUrl } of minimaxVariants) {
			addProvider({ api: "anthropic-messages", provider, baseUrl });
		}

		// Process Kimi For Coding models
		const kimiData = data["kimi-for-coding"] || data["kimi-code-plan-global"] || data["kimi-code-plan-cn"];
		if (kimiData?.models) {
			const kimiModels = kimiData.models;
			const hasCanonicalModel = Object.hasOwn(kimiModels, "kimi-for-coding");

			const kimiAliases = new Set(["k2p5", "k2p6"]);

			for (const [modelId, m] of toolModels(kimiModels)) {
				// models.dev may expose versioned aliases (e.g. k2p5/k2p6).
				// Normalize aliases to the canonical model id and drop duplicates when canonical exists.
				const alias = kimiAliases.has(modelId);
				if (alias && hasCanonicalModel) continue;

				models.push({
					...modelFields(modelId, m),
					...(alias ? { id: "kimi-for-coding", name: "Kimi For Coding" } : {}),
					api: "anthropic-messages",
					provider: "kimi-coding",
					// Kimi For Coding's Anthropic-compatible API - SDK appends /v1/messages
					baseUrl: "https://api.kimi.com/coding",
					headers: { ...KIMI_STATIC_HEADERS },
					compat: { authFormat: "bearer" },
				});
			}
		}

		// Process Moonshot AI models
		const moonshotVariants = [
			{ provider: "moonshotai", baseUrl: "https://api.moonshot.ai/v1" },
			{ provider: "moonshotai-cn", baseUrl: "https://api.moonshot.cn/v1" },
		] as const;
		const moonshotCompat: OpenAICompletionsCompat = {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			maxTokensField: "max_tokens",
			supportsStrictMode: false,
		};

		for (const { provider, baseUrl } of moonshotVariants) {
			addProvider({ api: "openai-completions", provider, baseUrl, compat: moonshotCompat });
		}

		// Process Xiaomi MiMo models
		// Built-in `xiaomi` targets the API billing endpoint (single stable URL,
		// keys from platform.xiaomimimo.com). The three `xiaomi-token-plan-*`
		// providers cover prepaid Token Plan endpoints in cn / ams / sgp.
		const xiaomiCompat: OpenAICompletionsCompat = {
			requiresReasoningContentOnAssistantMessages: true,
			thinkingFormat: "deepseek",
		};
		const xiaomiVariants = [
			{ provider: "xiaomi", baseUrl: "https://api.xiaomimimo.com/v1" },
			{ provider: "xiaomi-token-plan-cn", baseUrl: "https://token-plan-cn.xiaomimimo.com/v1" },
			{ provider: "xiaomi-token-plan-ams", baseUrl: "https://token-plan-ams.xiaomimimo.com/v1" },
			{ provider: "xiaomi-token-plan-sgp", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1" },
		] as const;

		for (const { provider, baseUrl } of xiaomiVariants) {
			for (const [modelId, m] of toolModels(data.xiaomi?.models)) {
				if (provider.startsWith("xiaomi-token-plan-") && modelId === "mimo-v2-flash") continue;

				models.push({
					...modelFields(modelId, m),
					api: "openai-completions",
					provider,
					baseUrl,
					compat: xiaomiCompat,
				});
			}
		}

		// Alibaba Cloud Model Studio Token Plan exposes the same OpenAI-compatible catalog in two regions.
		for (const { source, provider, baseUrl } of QWEN_TOKEN_PLAN_VARIANTS) {
			addProvider({ api: "openai-completions", provider, baseUrl, compat: QWEN_TOKEN_PLAN_COMPAT }, source);
		}

		console.log(`Loaded ${models.length} tool-capable models from models.dev`);
		return models;
	} catch (error) {
		throw new Error("Failed to load models.dev data", { cause: error });
	}
}

function formatCatalogModelLine(model: Model<Api>): string {
	const parts: string[] = [
		`id: ${JSON.stringify(model.id)}`,
		`name: ${JSON.stringify(model.name)}`,
		`api: ${JSON.stringify(model.api)}`,
		`provider: ${JSON.stringify(model.provider)}`,
	];
	if (model.baseUrl !== undefined) parts.push(`baseUrl: ${JSON.stringify(model.baseUrl)}`);
	if (model.headers) parts.push(`headers: ${JSON.stringify(model.headers)}`);
	if (model.compat) parts.push(`compat: ${JSON.stringify(model.compat)}`);
	if (model.kind) parts.push(`kind: ${JSON.stringify(model.kind)}`);
	if (model.upstream) parts.push(`upstream: ${JSON.stringify(model.upstream)}`);
	if (model.catalogAliases?.length) parts.push("catalogAliases: " + JSON.stringify(model.catalogAliases));
	if (model.catalogMinimumPlan) parts.push(`catalogMinimumPlan: ${JSON.stringify(model.catalogMinimumPlan)}`);
	parts.push(`reasoning: ${model.reasoning}`);
	if (model.defaultThinkingLevel) parts.push(`defaultThinkingLevel: ${JSON.stringify(model.defaultThinkingLevel)}`);
	if (model.thinkingLevelMap) parts.push(`thinkingLevelMap: ${JSON.stringify(model.thinkingLevelMap)}`);
	if (model.textToolCallProtocol) parts.push(`textToolCallProtocol: true`);
	if (model.openaiResponsesLite) parts.push(`openaiResponsesLite: true`);
	if (model.serviceTiers !== undefined) parts.push(`serviceTiers: ${JSON.stringify(model.serviceTiers)}`);
	if (model.defaultServiceTier !== undefined) {
		parts.push(`defaultServiceTier: ${JSON.stringify(model.defaultServiceTier)}`);
	}
	if (model.longContextPricing) parts.push(`longContextPricing: ${JSON.stringify(model.longContextPricing)}`);
	parts.push(`input: ${JSON.stringify(model.input)}`);
	if (model.supportedImageMimeTypes) {
		parts.push(`supportedImageMimeTypes: ${JSON.stringify(model.supportedImageMimeTypes)}`);
	}
	const costParts = [
		`input: ${model.cost.input}`,
		`output: ${model.cost.output}`,
		`cacheRead: ${model.cost.cacheRead}`,
		`cacheWrite: ${model.cost.cacheWrite}`,
	];
	if (model.cost.tiers && model.cost.tiers.length > 0) {
		costParts.push(`tiers: ${JSON.stringify(model.cost.tiers)}`);
	}
	parts.push(`cost: { ${costParts.join(", ")} }`);
	if (model.costDefaulted) parts.push("costDefaulted: true");
	parts.push(`contextWindow: ${model.contextWindow}`);
	if (model.autoCompactionTriggerTokens !== undefined) {
		parts.push(`autoCompactionTriggerTokens: ${model.autoCompactionTriggerTokens}`);
	}
	parts.push(`maxTokens: ${model.maxTokens}`);
	return `\t\t${JSON.stringify(model.id)}: { ${parts.join(", ")} } satisfies Model<${JSON.stringify(model.api)}>,\n`;
}

async function generateModels() {
	const staticOnlyProviders = new Set(["deepseek", "fugu", "google-vertex", "llama-cpp", "typesafe"]);
	const needOpenRouter =
		!modelCatalogProvider ||
		modelCatalogProvider === "openrouter" ||
		modelCatalogProvider === "openai" ||
		modelCatalogProvider === "openai-codex" ||
		modelCatalogProvider === "azure-openai-responses";
	const needAiGateway = !modelCatalogProvider || modelCatalogProvider === "vercel-ai-gateway";
	// Command Code publishes its own catalogue; no other source lists its models.
	const needCommandCode = !modelCatalogProvider || modelCatalogProvider === COMMAND_CODE_PROVIDER;
	const needModelsDev =
		!modelCatalogProvider ||
		(!staticOnlyProviders.has(modelCatalogProvider) &&
			modelCatalogProvider !== "openrouter" &&
			modelCatalogProvider !== "vercel-ai-gateway" &&
			modelCatalogProvider !== COMMAND_CODE_PROVIDER);

	// Fetch required upstream catalogs concurrently
	const [
		modelsDevModels,
		{ models: openRouterModels, metadata: openRouterMetadata },
		aiGatewayModels,
		commandCodeModels,
	] = await Promise.all([
		needModelsDev ? loadModelsDevData() : Promise.resolve([] as Model<any>[]),
		needOpenRouter
			? fetchOpenRouterModels()
			: Promise.resolve({
					models: [] as Model<"openai-completions">[],
					metadata: new Map<string, OpenRouterCatalogMetadata>(),
				}),
		needAiGateway ? fetchAiGatewayModels() : Promise.resolve([] as Model<any>[]),
		needCommandCode
			? loadCommandCodeModels(process.env.PI_COMMAND_CODE_CATALOG_FILE).catch((error: unknown) => {
					throw new Error("Failed to load Command Code models", { cause: error });
				})
			: Promise.resolve([] as Model<any>[]),
	]);
	const compatibilityModelId = (model: Model<Api>): string =>
		model.provider === "openrouter" ? openRouterMetadata.get(model.id)?.targetId ?? model.id : model.id;
	// Empty feeds cannot be distinguished from an upstream outage or schema change.
	// Refuse publication before adding synthetic entries that could hide a failed source.
	for (const [source, requested, models] of [
		["models.dev", needModelsDev, modelsDevModels],
		["OpenRouter", needOpenRouter, openRouterModels],
		["Vercel AI Gateway", needAiGateway, aiGatewayModels],
		["Command Code", needCommandCode, commandCodeModels],
	] as const) {
		if (requested && models.length === 0) {
			throw new Error(`Refusing to publish model catalog: ${source} returned no usable models`);
		}
	}

	const minimaxDirectSupportedIds = new Set(["MiniMax-M2.7", "MiniMax-M2.7-highspeed"]);
	const providers: Record<string, Record<string, Model<any>>> = {};
	const allModels: Model<any>[] = [];
	const getIndexedModel = (provider: string, id: string): Model<any> | undefined => providers[provider]?.[id];
	const hasIndexedModel = (provider: string, id: string): boolean => getIndexedModel(provider, id) !== undefined;
	const registerModel = (model: Model<any>): void => {
		if (retiredDaybreakModelError(model.provider, model.id)) return;
		let providerModels = providers[model.provider];
		if (!providerModels) {
			providerModels = {};
			providers[model.provider] = providerModels;
		}
		// Only add if not already present (models.dev takes priority over OpenRouter)
		if (providerModels[model.id]) return;
		providerModels[model.id] = model;
		allModels.push(model);
	};

	// Combine models (models.dev has priority) and index by provider + model ID in a single pass
	for (const group of [
		modelsDevModels,
		openRouterModels,
		aiGatewayModels,
		commandCodeModels,
		FUGU_MODELS,
		TYPESAFE_MODELS,
	]) {
		for (const model of group) {
			if (model.provider === "xai" && XAI_BUILTIN_EXCLUDED_MODEL_IDS.has(model.id)) continue;
			if ((model.provider === "opencode" || model.provider === "opencode-go") && model.id === "gpt-5.3-codex-spark") {
				continue;
			}
			if (
				(model.provider === "minimax" || model.provider === "minimax-cn") &&
				!minimaxDirectSupportedIds.has(model.id)
			) {
				continue;
			}
			registerModel(model);
		}
	}

	// Fix incorrect cache pricing for Claude Opus 4.5 from models.dev
	// models.dev has 3x the correct pricing (1.5/18.75 instead of 0.5/6.25)
	const opus45 = getIndexedModel("anthropic", "claude-opus-4-5");
	if (opus45) {
		opus45.cost.cacheRead = 0.5;
		opus45.cost.cacheWrite = 6.25;
	}

	// Temporary overrides until upstream model metadata is corrected.
	for (const candidate of allModels) {
		if (candidate.provider === "amazon-bedrock" && candidate.id.includes("anthropic.claude-opus-4-6-v1")) {
			candidate.cost.cacheRead = 0.5;
			candidate.cost.cacheWrite = 6.25;
		}
		if (
			(candidate.provider === "anthropic" ||
				candidate.provider === "opencode" ||
				candidate.provider === "opencode-go" ||
				candidate.provider === "github-copilot") &&
			(candidate.id === "claude-opus-4-6" ||
				candidate.id === "claude-sonnet-4-6" ||
				candidate.id === "claude-opus-4.6" ||
				candidate.id === "claude-sonnet-4.6")
		) {
			candidate.contextWindow = 1000000;
		}

		// OpenCode variants list Claude Sonnet 4/4.5 with 1M context, actual limit is 200K
		if (
			(candidate.provider === "opencode" || candidate.provider === "opencode-go") &&
			(candidate.id === "claude-sonnet-4-5" || candidate.id === "claude-sonnet-4")
		) {
			candidate.contextWindow = 200000;
		}
		if ((candidate.provider === "opencode" || candidate.provider === "opencode-go") && candidate.id === "gpt-5.4") {
			candidate.contextWindow = 272000;
			candidate.maxTokens = 128000;
		}
		// Direct OpenAI GPT-5.4/5.5/5.6 requests stay in the short-context pricing tier by default:
		// above 272k input tokens the whole request bills at the long-context rate (cost.tiers), so
		// the advertised window stops there, as in Codex's own catalogue. A models.json override can
		// raise it; the retained tier prices what runs above the threshold.
		if (
			candidate.provider === "openai" &&
			(candidate.id === "gpt-5.4" || candidate.id === "gpt-5.5" || isOpenAiResponsesLiteFamily(candidate.id))
		) {
			candidate.contextWindow = OPENAI_LONG_CONTEXT_INPUT_THRESHOLD;
			candidate.maxTokens = 128000;
		}
		// Keep selected OpenRouter model metadata stable until upstream settles.
		if (candidate.provider === "openrouter" && candidate.id === "moonshotai/kimi-k2.5") {
			candidate.cost.input = 0.41;
			candidate.cost.output = 2.06;
			candidate.cost.cacheRead = 0.07;
			candidate.maxTokens = 4096;
		}
		if (
			candidate.provider === "openrouter" &&
			compatibilityModelId(candidate).startsWith("moonshotai/kimi-k2.6")
		) {
			candidate.compat = { ...candidate.compat, supportsDeveloperRole: false };
		}
		if (candidate.provider === "openrouter" && candidate.id === "z-ai/glm-5") {
			candidate.cost.input = 0.6;
			candidate.cost.output = 1.9;
			candidate.cost.cacheRead = 0.119;
		}

	}


	// Add built-in local llama.cpp OpenAI-compatible server profile
	if (!hasIndexedModel("llama-cpp", "local")) {
		registerModel({
			id: "local",
			name: "llama.cpp local server",
			api: "openai-completions",
			provider: "llama-cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			},
			contextWindow: 32768,
			maxTokens: 4096,
			compat: {
				supportsDeveloperRole: false,
				supportsStore: false,
				supportsReasoningEffort: false,
				maxTokensField: "max_tokens",
				supportsStrictMode: false,
			},
		});
	}

	// Retain Kimi only for a populated gateway. A missing provider must fail the refresh guard.
	if (Object.hasOwn(providers, "cloudflare-ai-gateway")) {
		registerModel({
			id: "workers-ai/@cf/moonshotai/kimi-k2.6",
			name: "Kimi K2.6",
			api: "openai-completions",
			provider: "cloudflare-ai-gateway",
			baseUrl: CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL,
			compat: { sendSessionAffinityHeaders: true },
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 },
			contextWindow: 262144,
			maxTokens: 256000,
		});
	}
	// Grok Build Fast costs 2x standard rates, or 1.5x the long-context rate.
	// https://docs.x.ai/developers/release-notes (Grok 4.7)
	const grok47 = getIndexedModel("xai", "grok-4.7");
	if (grok47 && !hasIndexedModel("xai", "grok-4.7-build-fast")) {
		const double = (value: number) => roundCost(value * 2);
		registerModel({
			...grok47,
			id: "grok-4.7-build-fast",
			name: "Grok 4.7 Fast",
			cost: {
				input: double(grok47.cost.input),
				output: double(grok47.cost.output),
				cacheRead: double(grok47.cost.cacheRead),
				cacheWrite: double(grok47.cost.cacheWrite),
				...(grok47.cost.tiers
					? {
							tiers: grok47.cost.tiers.map((tier) => ({
								...tier,
								input: roundCost((tier.input ?? grok47.cost.input) * 1.5),
								output: roundCost((tier.output ?? grok47.cost.output) * 1.5),
								cacheRead: roundCost((tier.cacheRead ?? grok47.cost.cacheRead) * 1.5),
								cacheWrite: roundCost((tier.cacheWrite ?? grok47.cost.cacheWrite) * 1.5),
							})),
						}
					: {}),
			},
		});
	}
	if (!hasIndexedModel("openrouter", "stealth/ox-alpha")) {
		registerModel({
			id: "stealth/ox-alpha",
			name: "Ox Alpha",
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
			thinkingLevelMap: { off: null, max: "max" },
			textToolCallProtocol: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 131072,
		});
	}

	// Add missing EU Opus 4.6 profile
	if (!hasIndexedModel("amazon-bedrock", "eu.anthropic.claude-opus-4-6-v1")) {
		registerModel({
			id: "eu.anthropic.claude-opus-4-6-v1",
			name: "Claude Opus 4.6 (EU)",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			baseUrl: getBedrockBaseUrl("eu.anthropic.claude-opus-4-6-v1"),
			reasoning: true,
			input: ["text", "image"],
			cost: {
				input: 5,
				output: 25,
				cacheRead: 0.5,
				cacheWrite: 6.25,
			},
			contextWindow: 200000,
			maxTokens: 128000,
		});
	}

	// Add missing Claude Opus 5.6 and Sonnet 5.6 Bedrock inference profiles until models.dev includes them.
	if (Object.hasOwn(providers, "amazon-bedrock")) {
		const bedrock56Profiles: Array<{
			id: string;
			name: string;
			cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
		}> = [
			{ id: "global.anthropic.claude-opus-5-6", name: "Claude Opus 5.6 (Global)", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
			{ id: "anthropic.claude-opus-5-6", name: "Claude Opus 5.6", cost: { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 5.5 } },
			{ id: "us.anthropic.claude-opus-5-6", name: "Claude Opus 5.6 (US)", cost: { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 5.5 } },
			{ id: "eu.anthropic.claude-opus-5-6", name: "Claude Opus 5.6 (EU)", cost: { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 5.5 } },
			{ id: "au.anthropic.claude-opus-5-6", name: "Claude Opus 5.6 (AU)", cost: { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 5.5 } },
			{ id: "jp.anthropic.claude-opus-5-6", name: "Claude Opus 5.6 (JP)", cost: { input: 4.4, output: 22, cacheRead: 0.22, cacheWrite: 5.5 } },
			{ id: "global.anthropic.claude-sonnet-5-6", name: "Claude Sonnet 5.6 (Global)", cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
			{ id: "anthropic.claude-sonnet-5-6", name: "Claude Sonnet 5.6", cost: { input: 2.2, output: 11, cacheRead: 0.11, cacheWrite: 2.75 } },
			{ id: "us.anthropic.claude-sonnet-5-6", name: "Claude Sonnet 5.6 (US)", cost: { input: 2.2, output: 11, cacheRead: 0.11, cacheWrite: 2.75 } },
			{ id: "eu.anthropic.claude-sonnet-5-6", name: "Claude Sonnet 5.6 (EU)", cost: { input: 2.2, output: 11, cacheRead: 0.11, cacheWrite: 2.75 } },
			{ id: "au.anthropic.claude-sonnet-5-6", name: "Claude Sonnet 5.6 (AU)", cost: { input: 2.2, output: 11, cacheRead: 0.11, cacheWrite: 2.75 } },
			{ id: "jp.anthropic.claude-sonnet-5-6", name: "Claude Sonnet 5.6 (JP)", cost: { input: 2.2, output: 11, cacheRead: 0.11, cacheWrite: 2.75 } },
			{ id: "ca.anthropic.claude-sonnet-5-6", name: "Claude Sonnet 5.6 (Canada)", cost: { input: 2.2, output: 11, cacheRead: 0.11, cacheWrite: 2.75 } },
		];
		for (const profile of bedrock56Profiles) {
			if (hasIndexedModel("amazon-bedrock", profile.id)) continue;
			registerModel({
				id: profile.id,
				name: profile.name,
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				baseUrl: getBedrockBaseUrl(profile.id),
				reasoning: true,
				input: ["text", "image"],
				cost: profile.cost,
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			});
		}
	}

	for (const version of ["4.6", "4.7", "4.8"]) {
		const id = `claude-opus-${version.replace(".", "-")}`;
		if (hasIndexedModel("anthropic", id)) continue;
		registerModel({
			id,
			name: `Claude Opus ${version}`,
			api: "anthropic-messages",
			baseUrl: "https://api.anthropic.com",
			provider: "anthropic",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		});
	}

	// Add missing Claude Sonnet 4.6
	if (!hasIndexedModel("anthropic", "claude-sonnet-4-6")) {
		registerModel({
			id: "claude-sonnet-4-6",
			name: "Claude Sonnet 4.6",
			api: "anthropic-messages",
			baseUrl: "https://api.anthropic.com",
			provider: "anthropic",
			reasoning: true,
			input: ["text", "image"],
			cost: {
				input: 3,
				output: 15,
				cacheRead: 0.3,
				cacheWrite: 3.75,
			},
			contextWindow: 1000000,
			maxTokens: 64000,
		});
	}

	const sonnet55 = getIndexedModel("anthropic", "claude-sonnet-5-5");
	if (sonnet55) {
		sonnet55.defaultThinkingLevel = "medium";
	} else {
		registerModel({
			id: "claude-sonnet-5-5",
			name: "Claude Sonnet 5.5",
			api: "anthropic-messages",
			baseUrl: "https://api.anthropic.com",
			provider: "anthropic",
			reasoning: true,
			defaultThinkingLevel: "medium",
			input: ["text", "image"],
			cost: {
				input: 2,
				output: 10,
				cacheRead: 0.2,
				cacheWrite: 2.5,
			},
			contextWindow: 1_000_000,
			maxTokens: 128_000,
		});
	}

	// Add missing Gemini 3.1 Flash Lite Preview until models.dev includes it.
	if (!hasIndexedModel("google", "gemini-3.1-flash-lite-preview")) {
		registerModel({
			id: "gemini-3.1-flash-lite-preview",
			name: "Gemini 3.1 Flash Lite Preview",
			api: "google-generative-ai",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			provider: "google",
			reasoning: true,
			input: ["text", "image"],
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			},
			contextWindow: 1048576,
			maxTokens: 65536,
		});
	}

	// Retain Gemini 2.0 Flash while it remains part of the public Google API contract.
	if (!hasIndexedModel("google", "gemini-2.0-flash")) {
		registerModel({
			id: "gemini-2.0-flash",
			name: "Gemini 2.0 Flash",
			api: "google-generative-ai",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			provider: "google",
			reasoning: false,
			input: ["text", "image"],
			cost: {
				input: 0.1,
				output: 0.4,
				cacheRead: 0.025,
				cacheWrite: 0,
			},
			contextWindow: 1048576,
			maxTokens: 8192,
		});
	}

	// GPT-5.6 and GPT-6 public API metadata: models.dev is the source of truth for prices, tiers and
	// limits. The table below only backs the family while the catalogue lags a launch; it never
	// overrides a listed entry (the 2026-07-30 Terra/Luna price cut sat unnoticed for a month while it
	// did). The reasoning default is ours in either case. GPT-6 Astra prices are the OpenAI model page
	// of 2026-09-03 (input 10, cached 1, cache write 12.5, output 50; the long tier above 272k input
	// tokens is 2x input and cache, 1.5x output, as for 5.6).
	const openAiFlagshipModels = [
		{ id: "gpt-5.6", name: "GPT-5.6", input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
		{ id: "gpt-5.6-sol", name: "GPT-5.6 Sol", input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 },
		{ id: "gpt-5.6-terra", name: "GPT-5.6 Terra", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 },
		{ id: "gpt-5.6-luna", name: "GPT-5.6 Luna", input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
		{ id: "gpt-6-astra", name: "GPT-6 Astra", input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
		// https://developers.openai.com/api/docs/pricing: GPT-6.1 Sol and Terra cached input is 5% of input.
		{ id: "gpt-6.1-sol", name: "GPT-6.1 Sol", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
		{ id: "gpt-6.1-terra", name: "GPT-6.1 Terra", input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
		// https://developers.openai.com/api/docs/models/gpt-6.2-astra
		{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
		// https://developers.openai.com/api/docs/models/gpt-6.2-sol
		{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	] as const;
	for (const spec of openAiFlagshipModels) {
		const existing = getIndexedModel("openai", spec.id);
		if (existing) {
			existing.defaultThinkingLevel = "medium";
			continue;
		}
		const openRouterListing = getIndexedModel("openrouter", `openai/${spec.id}`);
		const fallbackCost =
			openRouterListing?.cost ??
			withOpenAiLongContextTier({
				input: spec.input,
				output: spec.output,
				cacheRead: spec.cacheRead,
				cacheWrite: spec.cacheWrite,
			});
		registerModel({
			id: spec.id,
			name: spec.name,
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			provider: "openai",
			reasoning: true,
			defaultThinkingLevel: "medium",
			input: openRouterListing ? [...openRouterListing.input] : ["text", "image"],
			cost: {
				...fallbackCost,
				...(fallbackCost.tiers
					? { tiers: fallbackCost.tiers.map((tier: NonNullable<Model<Api>["cost"]["tiers"]>[number]) => ({ ...tier })) }
					: {}),
			},
			contextWindow: OPENAI_LONG_CONTEXT_INPUT_THRESHOLD,
			maxTokens: 128_000,
		});
	}

	// Add missing gpt models
	if (!hasIndexedModel("openai", "gpt-5-chat-latest")) {
		registerModel({
			id: "gpt-5-chat-latest",
			name: "GPT-5 Chat Latest",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			provider: "openai",
			reasoning: false,
			input: ["text", "image"],
			cost: {
				input: 1.25,
				output: 10,
				cacheRead: 0.125,
				cacheWrite: 0,
			},
			contextWindow: 128000,
			maxTokens: 16384,
		});
	}

	if (!hasIndexedModel("openai", "gpt-5.1-codex")) {
		registerModel({
			id: "gpt-5.1-codex",
			name: "GPT-5.1 Codex",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			provider: "openai",
			reasoning: true,
			input: ["text", "image"],
			cost: {
				input: 1.25,
				output: 5,
				cacheRead: 0.125,
				cacheWrite: 1.25,
			},
			contextWindow: 400000,
			maxTokens: 128000,
		});
	}

	if (!hasIndexedModel("openai", "gpt-5.1-codex-max")) {
		registerModel({
			id: "gpt-5.1-codex-max",
			name: "GPT-5.1 Codex Max",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			provider: "openai",
			reasoning: true,
			input: ["text", "image"],
			cost: {
				input: 1.25,
				output: 10,
				cacheRead: 0.125,
				cacheWrite: 0,
			},
			contextWindow: 400000,
			maxTokens: 128000,
		});
	}

	if (!hasIndexedModel("openai", "gpt-5.3-codex-spark")) {
		registerModel({
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			provider: "openai",
			reasoning: true,
			input: ["text"],
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			},
			contextWindow: 128000,
			maxTokens: 16384,
		});
	}

	if (!hasIndexedModel("github-copilot", "gpt-4.1")) {
		registerModel({
			id: "gpt-4.1",
			name: "GPT-4.1",
			api: "openai-completions",
			provider: "github-copilot",
			baseUrl: "https://api.individual.githubcopilot.com",
			headers: { ...COPILOT_STATIC_HEADERS },
			compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
			reasoning: false,
			input: ["text", "image"],
			cost: {
				input: 2,
				output: 8,
				cacheRead: 0.5,
				cacheWrite: 0,
			},
			contextWindow: 128000,
			maxTokens: 16384,
		});
	}

	for (const version of ["5.2", "5.3"]) {
		const id = `gpt-${version}-codex`;
		if (hasIndexedModel("github-copilot", id)) continue;
		registerModel({
			id,
			name: `GPT-${version} Codex`,
			api: "openai-responses",
			provider: "github-copilot",
			baseUrl: "https://api.individual.githubcopilot.com",
			headers: { ...COPILOT_STATIC_HEADERS },
			reasoning: true,
			thinkingLevelMap: { off: null, minimal: "low", xhigh: "xhigh" },
			input: ["text", "image"],
			cost: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
			contextWindow: 400_000,
			maxTokens: 128_000,
		});
	}

	if (!hasIndexedModel("openai", "gpt-5.4")) {
		registerModel({
			id: "gpt-5.4",
			name: "GPT-5.4",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			provider: "openai",
			reasoning: true,
			input: ["text", "image"],
			cost: {
				input: 2.5,
				output: 15,
				cacheRead: 0.25,
				cacheWrite: 0,
			},
			contextWindow: 272000,
			maxTokens: 128000,
		});
	}

	const deepseekCompat: OpenAICompletionsCompat = {
		requiresReasoningContentOnAssistantMessages: true,
		thinkingFormat: "deepseek",
	};
	const deepseekV4Models: Model<"openai-completions">[] = [
		{
			id: "deepseek-v4-flash",
			name: "DeepSeek V4 Flash",
			api: "openai-completions",
			baseUrl: "https://api.deepseek.com",
			provider: "deepseek",
			reasoning: true,
			input: ["text"],
			cost: {
				input: 0.14,
				output: 0.28,
				cacheRead: 0.0028,
				cacheWrite: 0,
			},
			contextWindow: 1000000,
			maxTokens: 384000,
			compat: deepseekCompat,
		},
		{
			id: "deepseek-v4-pro",
			name: "DeepSeek V4 Pro",
			api: "openai-completions",
			baseUrl: "https://api.deepseek.com",
			provider: "deepseek",
			reasoning: true,
			input: ["text"],
			cost: {
				input: 0.435,
				output: 0.87,
				cacheRead: 0.003625,
				cacheWrite: 0,
			},
			contextWindow: 1000000,
			maxTokens: 384000,
			compat: deepseekCompat,
		},
	];
	for (const model of deepseekV4Models) {
		registerModel(model);
	}

	for (const candidate of allModels) {
		if (
			candidate.api === "openai-completions" &&
			compatibilityModelId(candidate).includes("deepseek-v4") &&
			(candidate.provider === "deepseek" || candidate.provider === "openrouter")
		) {
			candidate.compat = {
				...candidate.compat,
				...(candidate.provider === "openrouter"
					? {
							requiresReasoningContentOnAssistantMessages:
								deepseekCompat.requiresReasoningContentOnAssistantMessages,
						}
					: deepseekCompat),
			};
		}
	}

	for (const candidate of allModels) {
		if (
			(candidate.provider === "minimax" || candidate.provider === "minimax-cn") &&
			minimaxDirectSupportedIds.has(candidate.id)
		) {
			candidate.contextWindow = 204800;
			candidate.maxTokens = 131072;
		}
	}

	// OpenAI Codex (ChatGPT OAuth) models. ChatGPT subscriptions are not billed per token; the
	// catalogue mirrors OpenAI's list prices for usage display.
	const CODEX_BASE_URL = "https://chatgpt.com/backend-api";
	// Every model Codex's own catalogue offers for picking (scripts/data/codex-models.json, pinned by
	// scripts/sync-codex-models.ts) is derived from it: which models exist, their context window,
	// image input, Responses Lite, and reasoning levels. Pricing and the output cap are not in Codex's
	// catalogue and come from the public listing of the same OpenAI model: models.dev's, then
	// OpenRouter's. A model neither lists is left out with a warning instead of given invented numbers.
	const needCodexCatalogue =
		!modelCatalogProvider ||
		modelCatalogProvider === "openai-codex" ||
		modelCatalogProvider === "openai" ||
		modelCatalogProvider === "azure-openai-responses";
	const codexCatalogue = needCodexCatalogue
		? (JSON.parse(readFileSync(join(__dirname, "data", "codex-models.json"), "utf8")) as {
				models: CodexCatalogueModel[];
			})
		: { models: [] as CodexCatalogueModel[] };
	for (const entry of codexCatalogue.models) {
		if (entry.visibility !== "list") continue;
		const openRouterListing = getIndexedModel("openrouter", `openai/${entry.slug}`);
		// When models.dev lags a public OpenAI API launch that Codex and OpenRouter already list,
		// materialize the direct OpenAI entry from OpenRouter's listing so both `openai` and `openai-codex` stay current.
		if (
			entry.supported_in_api &&
			isOpenAiResponsesLiteFamily(entry.slug) &&
			!hasIndexedModel("openai", entry.slug) &&
			openRouterListing
		) {
			registerModel({
				id: entry.slug,
				name: entry.display_name,
				api: "openai-responses",
				baseUrl: "https://api.openai.com/v1",
				provider: "openai",
				reasoning: entry.supported_reasoning_levels.length > 0,
				defaultThinkingLevel: "medium",
				input: entry.input_modalities.filter((modality): modality is "text" | "image" =>
					modality === "text" || modality === "image",
				),
				cost: {
					...openRouterListing.cost,
					...(openRouterListing.cost.tiers
						? { tiers: openRouterListing.cost.tiers.map((tier: NonNullable<Model<Api>["cost"]["tiers"]>[number]) => ({ ...tier })) }
						: {}),
				},
				contextWindow: OPENAI_LONG_CONTEXT_INPUT_THRESHOLD,
				maxTokens: openRouterListing.maxTokens,
			});
		}
		const listing = getIndexedModel("openai", entry.slug) ?? openRouterListing;
		if (!listing) {
			// Published without a price would read as free; it is left out until a listing names one.
			console.warn(`Codex model ${entry.slug} left out: no OpenAI or OpenRouter listing names its price and output cap`);
			continue;
		}
		const levels = new Set(entry.supported_reasoning_levels);
		registerModel({
			id: entry.slug,
			name: entry.display_name,
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: CODEX_BASE_URL,
			reasoning: levels.size > 0,
			...(entry.default_reasoning_level ? { defaultThinkingLevel: entry.default_reasoning_level } : {}),
			thinkingLevelMap: codexThinkingLevelMap(entry),
			...(entry.use_responses_lite ? { openaiResponsesLite: true } : {}),
			...(entry.service_tiers !== undefined ? { serviceTiers: entry.service_tiers } : {}),
			...(typeof entry.default_service_tier === "string" ? { defaultServiceTier: entry.default_service_tier } : {}),
			input: entry.input_modalities.filter((modality): modality is "text" | "image" =>
				modality === "text" || modality === "image",
			),
			cost: {
				...listing.cost,
				...(listing.cost.tiers ? { tiers: listing.cost.tiers.map((tier: NonNullable<Model<Api>["cost"]["tiers"]>[number]) => ({ ...tier })) } : {}),
			},
			contextWindow: entry.context_window,
			maxTokens: listing.maxTokens,
		});
	}
	// Add missing Mistral Medium 3.5 model until models.dev includes it
	if (!hasIndexedModel("mistral", "mistral-medium-3.5")) {
		registerModel({
			id: "mistral-medium-3.5",
			name: "Mistral Medium 3.5",
			api: "mistral-conversations",
			provider: "mistral",
			baseUrl: "https://api.mistral.ai",
			reasoning: true,
			input: ["text", "image"],
			cost: {
				input: 1.5,
				output: 7.5,
				cacheRead: 0,
				cacheWrite: 0,
			},
			contextWindow: 262144, // 256k tokens
			maxTokens: 262144,
		});
	}

	// Keep the preview available until models.dev publishes it for both Token Plan regions.
	for (const { provider, baseUrl } of QWEN_TOKEN_PLAN_VARIANTS) {
		if (hasIndexedModel(provider, "qwen3.8-max-preview")) continue;
		registerModel({
			id: "qwen3.8-max-preview",
			name: "Qwen3.8 Max Preview",
			api: "openai-completions",
			provider,
			baseUrl,
			compat: QWEN_TOKEN_PLAN_COMPAT,
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		});
	}

	// Add "auto" alias for openrouter/auto
	if (!hasIndexedModel("openrouter", "auto")) {
		registerModel({
			id: "auto",
			name: "Auto",
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
			input: ["text", "image"],
			cost: {
				// we dont know about the costs because OpenRouter auto routes to different models
				// and then charges you for the underlying used model
				input:0,
				output:0,
				cacheRead:0,
				cacheWrite:0,
			},
			contextWindow: 2000000,
			maxTokens: 30000,
		});
	}

	// Add "fusion" alias for openrouter/fusion. OpenRouter exposes Fusion as a
	// router alias/plugin entry point; its model metadata does not advertise tools,
	// but the alias resolves to a concrete model that can invoke caller tools and
	// has the openrouter:fusion server tool auto-injected.
	if (!hasIndexedModel("openrouter", "openrouter/fusion")) {
		registerModel({
			id: "openrouter/fusion",
			name: "OpenRouter: Fusion",
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
			input: ["text"],
			cost: {
				// we dont know about the costs because Fusion routes to multiple models
				// and then charges you for the underlying used models
				input:0,
				output:0,
				cacheRead:0,
				cacheWrite:0,
			},
			contextWindow: 1000000,
			maxTokens: 30000,
		});
	}

	for (const [id, source] of [["typesafe/jev-1.13", TYPESAFE_MODELS[0]], ["typesafe/jev-latest", TYPESAFE_MODELS[1]]] as const) {
		if (hasIndexedModel("openrouter", id)) continue;
		registerModel({
			...source,
			id,
			name: `TypeSafe: ${source.name}`,
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			input: [...source.input],
			cost: { ...source.cost },
		});
	}

	if (!hasIndexedModel("openrouter", "mistralai/mistral-large-2512")) {
		const baseModel = getIndexedModel("openrouter", "mistralai/mistral-large");
		if (baseModel) {
			registerModel({
				...baseModel,
				id: "mistralai/mistral-large-2512",
				name: "Mistral Large 2512",
			});
		}
	}

	// Other gateways lack OpenRouter's explicit decisions modality for TypeSafe's System One engines.
	for (const model of allModels) {
		if (model.provider !== "openrouter" && /^~?typesafe\//.test(model.id)) model.kind = "judge";
	}

	const VERTEX_BASE_URL = "https://{location}-aiplatform.googleapis.com";
	const vertexModels: Model<"google-vertex">[] = [
		{
			id: "gemini-3-pro-preview",
			name: "Gemini 3 Pro Preview (Vertex)",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
			contextWindow: 1000000,
			maxTokens: 64000,
		},
		{
			id: "gemini-3.1-pro-preview",
			name: "Gemini 3.1 Pro Preview (Vertex)",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-3.1-pro-preview-customtools",
			name: "Gemini 3.1 Pro Preview Custom Tools (Vertex)",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-3-flash-preview",
			name: "Gemini 3 Flash Preview (Vertex)",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-2.0-flash",
			name: "Gemini 2.0 Flash (Vertex)",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 8192,
		},
		{
			id: "gemini-2.0-flash-lite",
			name: "Gemini 2.0 Flash Lite (Vertex)",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.075, output: 0.3, cacheRead: 0.01875, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro (Vertex)",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-2.5-flash",
			name: "Gemini 2.5 Flash (Vertex)",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-2.5-flash-lite-preview-09-2025",
			name: "Gemini 2.5 Flash Lite Preview 09-25 (Vertex)",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-2.5-flash-lite",
			name: "Gemini 2.5 Flash Lite (Vertex)",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: 65536,
		},
		{
			id: "gemini-1.5-pro",
			name: "Gemini 1.5 Pro (Vertex)",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 1.25, output: 5, cacheRead: 0.3125, cacheWrite: 0 },
			contextWindow: 1000000,
			maxTokens: 8192,
		},
		{
			id: "gemini-1.5-flash",
			name: "Gemini 1.5 Flash (Vertex)",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0.075, output: 0.3, cacheRead: 0.01875, cacheWrite: 0 },
			contextWindow: 1000000,
			maxTokens: 8192,
		},
		{
			id: "gemini-1.5-flash-8b",
			name: "Gemini 1.5 Flash-8B (Vertex)",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0.0375, output: 0.15, cacheRead: 0.01, cacheWrite: 0 },
			contextWindow: 1000000,
			maxTokens: 8192,
		},
	].map((spec): Model<"google-vertex"> => ({
		...spec,
		api: "google-vertex",
		provider: "google-vertex",
		baseUrl: VERTEX_BASE_URL,
		input: spec.input as ("text" | "image")[],
	}));
	for (const model of vertexModels) {
		registerModel(model);
	}

	for (const model of Object.values(providers.openai ?? {})) {
		// Azure availability is deployment-specific and is not yet documented for GPT-5.6 / GPT-6.
		if (model.api !== "openai-responses" || isOpenAiResponsesLiteFamily(model.id)) continue;
		registerModel({
			...model,
			api: "azure-openai-responses",
			provider: "azure-openai-responses",
			baseUrl: "",
		});
	}

	const bedrockSupportedImageMimeTypes = ["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp"];
	for (const model of allModels) {
		if (model.api === "bedrock-converse-stream" && model.input.includes("image")) {
			model.supportedImageMimeTypes = bedrockSupportedImageMimeTypes;
		}
		if (model.api === "openai-completions") {
			const cacheControlFormat = detectOpenRouterCacheControlFormat(model.provider, model.id);
			if (cacheControlFormat) model.compat = { ...model.compat, cacheControlFormat };
		}
		const metadata = model.provider === "openrouter" ? openRouterMetadata.get(model.id) : undefined;
		// Command Code's catalogue states each model's efforts; the name-based rules describe other routes.
		if (model.provider !== COMMAND_CODE_PROVIDER) applyThinkingLevelMetadata(model, compatibilityModelId(model));
		if (metadata?.thinkingLevelMap) {
			// Advertised efforts override name-based defaults. An omitted off mapping
			// preserves tool-use restrictions such as Mercury's always-on reasoning.
			mergeThinkingLevelMap(model, metadata.thinkingLevelMap);
		}
		if (metadata?.defaultThinkingLevel) model.defaultThinkingLevel = metadata.defaultThinkingLevel;
	}

	// Materialize TypeScript file in one join instead of repeated growing-prefix concatenations
	const outputChunks: string[] = [
		`// This file is auto-generated by scripts/generate-models.ts
// Refresh from the repository root with node packages/ai/scripts/check-model-catalog.mjs --write

import type { Api, Model } from "./types.ts";

/**
 * The catalog as data. Its literal shape deliberately does not flow into the API types: catalog
 * regenerations change data, not the type of \`getModel\` that every caller depends on.
 */
export const MODELS: Readonly<Record<string, Readonly<Record<string, Model<Api>>>>> = {
`,
	];

	// Generate provider sections (sorted for deterministic output)
	const sortedProviderIds = Object.keys(providers).sort();
	for (const providerId of sortedProviderIds) {
		const models = providers[providerId];
		outputChunks.push(`\t${JSON.stringify(providerId)}: {\n`);

		const sortedModelIds = Object.keys(models).sort();
		for (const modelId of sortedModelIds) {
			outputChunks.push(formatCatalogModelLine(models[modelId]));
		}

		outputChunks.push(`\t},\n`);
	}

	outputChunks.push(`};\n`);
	const output = outputChunks.join("");
	if (modelCatalogProvider) {
		return replaceModelCatalogProvider(readFileSync(committedModelCatalogPath, "utf8"), output, modelCatalogProvider);
	}

	// Print statistics
	const catalogModels = Object.values(providers).flatMap((models) => Object.values(models));
	const totalModels = catalogModels.length;
	const reasoningModels = catalogModels.filter(m => m.reasoning).length;

	console.log(`\nModel Statistics:`);
	console.log(`  Total catalog models: ${totalModels}`);
	console.log(`  Reasoning-capable models: ${reasoningModels}`);

	for (const [provider, models] of Object.entries(providers)) {
		console.log(`  ${provider}: ${Object.keys(models).length} models`);
	}
	return output;
}

await runModelCatalogGeneration({
	catalogPath: committedModelCatalogPath,
	outputPath: process.env.PI_MODEL_CATALOG_OUTPUT_PATH,
	fetchRequested: process.env.PI_FETCH_MODELS,
	generate: generateModels,
});

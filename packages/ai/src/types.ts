import type { AssistantMessageDiagnostic } from "./utils/diagnostics.ts";
import type { EventStream } from "./utils/generic-event-stream.ts";

/**
 * The stream every provider returns. Declared here, against the dependency-free generic
 * `EventStream`, so the vocabulary does not import the `AssistantMessageEventStream` class; that
 * class adds no members, so the two are mutually assignable.
 */
export type AssistantMessageEventStream = EventStream<AssistantMessageEvent, AssistantMessage>;

export type TextToolProtocolParseFailure = "overlap" | "unrecognized" | "unknown-tool" | "validation-failed";

export type TextToolProtocolVariant = "tool-tag" | "tool-call" | "fenced-json" | "function-xml";

export interface TextToolProtocolOptions {
	variant?: TextToolProtocolVariant;
}

export type KnownApi =
	| "openai-completions"
	| "mistral-conversations"
	| "openai-responses"
	| "azure-openai-responses"
	| "openai-codex-responses"
	| "anthropic-messages"
	| "bedrock-converse-stream"
	| "google-generative-ai"
	| "google-antigravity"
	| "google-vertex"
	| "command-code-generate";

export type Api = KnownApi | (string & {});

export type KnownImagesApi = "openrouter-images";

export type ImagesApi = KnownImagesApi | (string & {});

export type KnownProvider =
	| "amazon-bedrock"
	| "anthropic"
	| "google"
	| "google-vertex"
	| "openai"
	| "fugu"
	| "azure-openai-responses"
	| "openai-codex"
	| "deepseek"
	| "github-copilot"
	| "xai"
	| "groq"
	| "cerebras"
	| "openrouter"
	| "vercel-ai-gateway"
	| "zai"
	| "mistral"
	| "minimax"
	| "minimax-cn"
	| "moonshotai"
	| "moonshotai-cn"
	| "huggingface"
	| "fireworks"
	| "together"
	| "opencode"
	| "opencode-go"
	| "kimi-coding"
	| "command-code"
	| "llama-cpp"
	| "cloudflare-workers-ai"
	| "cloudflare-ai-gateway"
	| "qwen-token-plan"
	| "qwen-token-plan-cn"
	| "xiaomi"
	| "xiaomi-token-plan-cn"
	| "xiaomi-token-plan-ams"
	| "xiaomi-token-plan-sgp"
	| "typesafe";
export type Provider = KnownProvider | string;

export type KnownImagesProvider = "openrouter";

export type ImagesProvider = KnownImagesProvider | string;

export const VALID_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
	"persistent",
] as const;
export type ModelThinkingLevel = (typeof VALID_THINKING_LEVELS)[number];
export type ThinkingLevel = Exclude<ModelThinkingLevel, "off">;

// Persistent is a mode, never a stronger effort to pick when clamping or escalating.
export const RANKED_THINKING_LEVELS: readonly ModelThinkingLevel[] = VALID_THINKING_LEVELS.filter(
	(level) => level !== "persistent",
);
export type ThinkingLevelMap = Partial<Record<ModelThinkingLevel, string | null>>;

/** Token budgets for each thinking level (token-based providers only) */
export interface ThinkingBudgets {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
}

// Base options all providers share
export type CacheRetention = "none" | "short" | "long";
export type ReasoningMode = "standard" | "pro";
export type ReasoningContext = "auto" | "current_turn" | "all_turns";

export interface PromptCacheOptions {
	mode: "implicit" | "explicit";
	ttl: "30m";
}

export type Transport = "sse" | "websocket" | "websocket-cached" | "auto";
export type ServiceTier = "auto" | "default" | "fast" | "flex" | "scale" | "priority" | "ultrafast" | null;

/** Provider-advertised processing tier; availability is model/account specific. */
export interface ModelServiceTier {
	id: string;
	name: string;
	description: string;
}
export type OpenAICodexCyberAccessProgram = "standard" | "daybreak_blue" | "daybreak_red";
export type SessionAffinityFormat = "openai" | "openai-nosession" | "openrouter";

export interface ProviderResponse {
	status: number;
	headers: Record<string, string>;
}

export interface TextToolProtocolParseEvent {
	provider: string;
	model: string;
	variant: TextToolProtocolVariant;
	status: "parsed" | "failed";
	callCount: number;
	textLength: number;
	reason?: TextToolProtocolParseFailure;
}

export interface InteractiveAuthRecoveryRequest {
	method: "aws-sso";
	providerId: string;
	profile: string;
	errorName?: string;
	errorMessage: string;
	signal?: AbortSignal;
}

export type InteractiveAuthRecoveryHandler = (request: InteractiveAuthRecoveryRequest) => boolean | Promise<boolean>;

/** Physical provider completion, independent of a caller's cancellation or watchdog result. */
export interface ProviderResponseTicket {
	/** Terminal callbacks must be synchronous and infallible; retain their own diagnostics. */
	complete(message: AssistantMessage): void;
	failed(error: unknown): void;
	markPreWire?(): void;
	markWireSent?(): void;
}

export interface ProviderResponseObserver {
	/**
	 * Called once immediately before transport. Run every refusal, including the request signal,
	 * before synchronous admission checkpoints, so a checkpoint is written only for a request that
	 * is dispatched; retire any undispatched reservation before throwing. A returned ticket owns the
	 * physical response; later cancellation does not settle it.
	 */
	begin(model: Model<Api>, signal?: AbortSignal): ProviderResponseTicket;
}

export interface StreamOptions {
	/** Host-only physical request lifetime, consumed before provider dispatch. */
	providerResponseObserver?: ProviderResponseObserver;
	/**
	 * Whether a human-facing host may perform interactive recovery for this request.
	 * Background lanes must set "background" so providers never open browsers or request input.
	 */
	interactionMode?: "user" | "background";
	/** Request-scoped host boundary for human authentication. Never invoked by background requests. */
	onInteractiveAuthRecovery?: InteractiveAuthRecoveryHandler;
	/**
	 * Recover one rejected OAuth credential before any assistant output is accepted.
	 * The callback must not expose credentials in diagnostics.
	 */
	onAuthRejection?: (event: {
		providerId: string;
		status: 401;
		attempt: number;
	}) => string | undefined | Promise<string | undefined>;
	temperature?: number;
	maxTokens?: number;
	signal?: AbortSignal;
	/**
	 * Synchronous host policy checked at the last harness-owned provider handoff, after admission
	 * and credential loading. Throw to withhold the request. Consumed before provider dispatch;
	 * asynchronous guards are invalid. Does not cancel requests already handed to a provider.
	 */
	requestGuard?: (model: Model<Api>, signal: AbortSignal | undefined, activeApiKey?: string) => undefined;
	apiKey?: string;
	/**
	 * Non-secret host identity for the exact credential frozen into this request. Infrastructure
	 * wrappers may use it for account-scoped admission and limits; providers must not transmit it.
	 */
	providerAccountKey?: string;
	/**
	 * Non-secret provider-owned state frozen with the request credential. Generic transports never
	 * serialize it; only the selected provider may validate and consume it.
	 */
	providerRequestContext?: Readonly<Record<string, unknown>>;
	/**
	 * Preferred transport for providers that support multiple transports.
	 * Providers that do not support this option ignore it.
	 */
	transport?: Transport;
	/**
	 * Processing-tier preference for providers that support request scheduling tiers.
	 * For xAI, "priority" enables Priority Processing at the provider's premium token rate.
	 */
	serviceTier?: ServiceTier;
	/**
	 * Prompt cache retention preference. Providers map this to their supported values.
	 * Default: "short".
	 */
	cacheRetention?: CacheRetention;
	/** OpenAI Responses reasoning execution mode. Ignored by providers that do not support it. */
	reasoningMode?: ReasoningMode;
	/** OpenAI Responses persisted-reasoning scope. Ignored by providers that do not support it. */
	reasoningContext?: ReasoningContext;
	/** GPT-5.6 prompt-cache policy. Ignored by providers that do not support it. */
	promptCacheOptions?: PromptCacheOptions;
	/**
	 * Optional session identifier for providers that support session-based caching.
	 * Providers can use this to enable prompt caching, request routing, or other
	 * session-aware features. Ignored by providers that don't support it.
	 */
	sessionId?: string;
	/** Prompt cache routing key independent of provider conversation and transport state. */
	promptCacheKey?: string;
	/** Opaque conversation identity when several threads share a transport or prompt-cache route. */
	transportSessionId?: string;
	/**
	 * Optional callback for inspecting or replacing provider payloads before sending.
	 * Return undefined to keep the payload unchanged.
	 */
	onPayload?: (payload: unknown, model: Model<Api>) => unknown | undefined | Promise<unknown | undefined>;
	/**
	 * Optional callback invoked after an HTTP response is received and before
	 * its body stream is consumed.
	 */
	onResponse?: (response: ProviderResponse, model: Model<Api>) => void | Promise<void>;
	/**
	 * Optional custom HTTP headers to include in API requests.
	 * Merged with provider defaults; caller values override default headers.
	 * On AWS Bedrock these are injected via a Smithy `build`-step middleware so
	 * they are covered by SigV4 signing; reserved headers (`x-amz-*`,
	 * `authorization`, `host`) are silently ignored to preserve SigV4 / bearer auth.
	 */
	headers?: Record<string, string>;
	credentialHeaders?: Record<string, string>;
	credentialHeadersFor?: (apiKey: string) => Record<string, string> | undefined;
	/**
	 * HTTP request timeout in milliseconds for providers/SDKs that support it.
	 * For example, OpenAI and Anthropic SDK clients default to 10 minutes.
	 */
	timeoutMs?: number;
	/**
	 * WebSocket connect timeout in milliseconds for providers that support
	 * WebSocket transports. This covers the connection/open handshake only;
	 * stream idleness after connection uses timeoutMs.
	 */
	websocketConnectTimeoutMs?: number;
	/**
	 * Maximum retry attempts for providers/SDKs that support client-side retries.
	 * For example, OpenAI and Anthropic SDK clients default to 2.
	 */
	maxRetries?: number;
	/**
	 * Maximum delay in milliseconds to wait for a retry when the server requests a long wait.
	 * If the server's requested delay exceeds this value, the request fails immediately
	 * with an error containing the requested delay, allowing higher-level retry logic
	 * to handle it with user visibility.
	 * Default: 60000 (60 seconds). Set to 0 to disable the cap.
	 */
	maxRetryDelayMs?: number;
	/**
	 * Optional metadata to include in API requests.
	 * Providers extract the fields they understand and ignore the rest.
	 * For example, Anthropic uses `user_id` for abuse tracking and rate limiting.
	 */
	metadata?: Record<string, unknown>;
	/**
	 * Opt-in compatibility mode for models served without native tool-call parsing.
	 * When enabled, pi adds a deterministic text tool-call primer and converts
	 * recognized envelopes in assistant text back into ToolCall blocks.
	 */
	textToolCallProtocol?: boolean | TextToolProtocolOptions;
	/** Shape-only result of text-protocol parsing, used for model adaptation. */
	onTextToolProtocolParse?: (event: TextToolProtocolParseEvent) => void | Promise<void>;
}

export type ProviderStreamOptions = StreamOptions & Record<string, unknown>;

export interface ImagesOptions {
	signal?: AbortSignal;
	apiKey?: string;
	/**
	 * Optional callback for inspecting or replacing provider payloads before sending.
	 * Return undefined to keep the payload unchanged.
	 */
	onPayload?: (payload: unknown, model: ImagesModel<ImagesApi>) => unknown | undefined | Promise<unknown | undefined>;
	/**
	 * Optional callback invoked after an HTTP response is received.
	 */
	onResponse?: (response: ProviderResponse, model: ImagesModel<ImagesApi>) => void | Promise<void>;
	/**
	 * Optional custom HTTP headers to include in API requests.
	 * Merged with provider defaults; can override default headers.
	 */
	headers?: Record<string, string>;
	credentialHeaders?: Record<string, string>;
	/**
	 * HTTP request timeout in milliseconds for providers/SDKs that support it.
	 */
	timeoutMs?: number;
	/**
	 * Maximum retry attempts for providers/SDKs that support client-side retries.
	 */
	maxRetries?: number;
	/**
	 * Maximum delay in milliseconds to wait for a retry when the server requests a long wait.
	 * If the server's requested delay exceeds this value, the request fails immediately
	 * with an error containing the requested delay, allowing higher-level retry logic
	 * to handle it with user visibility.
	 * Default: 60000 (60 seconds). Set to 0 to disable the cap.
	 */
	maxRetryDelayMs?: number;
	/**
	 * Optional metadata to include in API requests.
	 * Providers extract the fields they understand and ignore the rest.
	 */
	metadata?: Record<string, unknown>;
}

export type ProviderImagesOptions = ImagesOptions & Record<string, unknown>;

// Unified options with reasoning passed to streamSimple() and completeSimple()
export interface SimpleStreamOptions extends StreamOptions {
	reasoning?: ModelThinkingLevel;
	/** Custom token budgets for thinking levels (token-based providers only) */
	thinkingBudgets?: ThinkingBudgets;
}

// Generic StreamFunction with typed options.
//
// Contract:
// - Must return an AssistantMessageEventStream.
// - Once invoked, request/model/runtime failures should be encoded in the
//   returned stream, not thrown.
// - Error termination must produce an AssistantMessage with stopReason
//   "error" or "aborted" and errorMessage, emitted via the stream protocol.
export type StreamFunction<TApi extends Api = Api, TOptions extends StreamOptions = StreamOptions> = (
	model: Model<TApi>,
	context: Context,
	options?: TOptions,
) => AssistantMessageEventStream;

export type ImagesFunction<TApi extends ImagesApi = ImagesApi, TOptions extends ImagesOptions = ImagesOptions> = (
	model: ImagesModel<TApi>,
	context: ImagesContext,
	options?: TOptions,
) => Promise<AssistantImages>;

export interface TextSignatureV1 {
	v: 1;
	id: string;
	phase?: "commentary" | "final_answer";
}

export interface TextContent {
	type: "text";
	text: string;
	textSignature?: string; // e.g., for OpenAI responses, message metadata (legacy id string or TextSignatureV1 JSON)
	/**
	 * Marks the last block of a cacheable prefix. A provider with block-level prompt caching places its cache
	 * breakpoint on this block; providers without it ignore the flag.
	 */
	cacheBoundary?: true;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string; // e.g., for OpenAI responses, the reasoning item ID
	/** When true, the thinking content was redacted by safety filters. The opaque
	 *  encrypted payload is stored in `thinkingSignature` so it can be passed back
	 *  to the API for multi-turn continuity. */
	redacted?: boolean;
}

export interface ImageContent {
	type: "image";
	data: string; // base64 encoded image data
	mimeType: string; // e.g., "image/jpeg", "image/png"
}

/** Captured native tool-search definitions. Names already use the provider's wire spelling. */
export interface ToolSearchResult {
	tools: Tool[];
	strict: boolean | null;
}

export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, any>;
	rawArguments?: Record<string, unknown>;
	repairNotes?: string[];
	source?: "text-protocol";
	errorMessage?: string;
	thoughtSignature?: string; // Google-specific: opaque signature for reusing thought context
	/** Client tool-search definitions captured from its accepted request, with the native item id when the call was one. */
	toolSearch?: ToolSearchResult & { id?: string };
}

export interface UsageCredit {
	type: string;
	amount: number;
	minimum: number;
}

export interface UsageModalityTokens {
	modality?: string;
	tokens: number;
}

export interface UsageBillableUnits {
	textCount?: number;
	imageCount?: number;
	videoDurationSeconds?: number;
	audioDurationSeconds?: number;
}

/** Provider-supplied breakdowns, not additional tokens or dollar-denominated costs. */
export interface UsageDetails {
	promptTokens?: number;
	answerTokens?: number;
	reasoningTokens?: number;
	toolPromptTokens?: number;
	promptModalities?: UsageModalityTokens[];
	cacheModalities?: UsageModalityTokens[];
	answerModalities?: UsageModalityTokens[];
	toolPromptModalities?: UsageModalityTokens[];
	trafficType?: string;
	billablePrompt?: UsageBillableUnits;
	billableCache?: UsageBillableUnits;
	toolCalls?: { functionName?: string; count: number; serverExecuted: boolean }[];
	consumedCredits?: UsageCredit[];
	remainingCredits?: UsageCredit[];
	cacheWriteWindows?: { ttlSeconds: number; tokens: number }[];
	serverToolRequests?: { webSearch?: number; webFetch?: number };
	serviceTier?: string;
	inferenceRegion?: string;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	details?: UsageDetails;
	cost: {
		/** A tier with no published dollar rates uses base model rates, not its tier-specific price. */
		estimate?: "base-rates";
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent)[];
	timestamp: number; // Unix timestamp in milliseconds
}

export interface AssistantMessage {
	role: "assistant";
	content: (TextContent | ThinkingContent | ToolCall)[];
	api: Api;
	provider: Provider;
	model: string;
	responseModel?: string; // Concrete `chunk.model` when different from the requested `model` (e.g. OpenRouter `auto` -> `anthropic/...`)
	responseId?: string; // Provider-specific response/message identifier when the upstream API exposes one
	diagnostics?: AssistantMessageDiagnostic[]; // Redacted provider/runtime diagnostics for failures and recoveries.
	usage: Usage;
	stopReason: StopReason;
	errorMessage?: string;
	timestamp: number; // Unix timestamp in milliseconds
}

/**
 * Why an errored tool result is an error.
 *
 * `tool_failure` — the tool could not perform the operation. `operation_outcome` — the tool ran the
 * operation to completion and is reporting its negative status (a process exit code, an empty match).
 * Absent means `tool_failure`, so results written before a tool classified itself are never mistaken
 * for completed operations.
 */
export type ToolErrorKind = "tool_failure" | "operation_outcome";

export interface ToolResultMessage<TDetails = any> {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	/** Persisted search output; failed or cancelled searches carry an empty tools list. */
	toolSearch?: ToolSearchResult;
	content: (TextContent | ImageContent)[]; // Supports text and images
	details?: TDetails;
	/** Provider usage spent inside a model-backed tool, when reported by that tool. */
	usage?: Usage;
	isError: boolean;
	/** Only meaningful when `isError`; absent is read as `tool_failure`. */
	errorKind?: ToolErrorKind;
	timestamp: number; // Unix timestamp in milliseconds
}

export type Message = UserMessage | AssistantMessage | ToolResultMessage;

export type ImagesInputContent = TextContent | ImageContent;
export type ImagesOutputContent = TextContent | ImageContent;

export interface ImagesContext {
	input: ImagesInputContent[];
}

export type ImagesStopReason = "stop" | "error" | "aborted";

export interface AssistantImages {
	api: ImagesApi;
	provider: ImagesProvider;
	model: string;
	output: ImagesOutputContent[];
	responseId?: string;
	usage?: Usage;
	stopReason: ImagesStopReason;
	errorMessage?: string;
	timestamp: number; // Unix timestamp in milliseconds
}

import type { TSchema } from "typebox";

export interface Tool<TParameters extends TSchema = TSchema> {
	name: string;
	description: string;
	parameters: TParameters;
	/**
	 * Keep this schema resident when tool schemas are deferred behind tool search: the harness expects the tool on a
	 * first call, so a discovery round before it would be wasted. Never sent to a provider.
	 */
	neverDefer?: boolean;
}

export interface Context {
	systemPrompt?: string;
	messages: Message[];
	tools?: Tool[];
}

/**
 * Event protocol for AssistantMessageEventStream.
 *
 * Streams should emit `start` before partial updates, then terminate with either:
 * - `done` carrying the final successful AssistantMessage, or
 * - `error` carrying the final AssistantMessage with stopReason "error" or "aborted"
 *   and errorMessage.
 */
export type AssistantMessageEvent =
	| { type: "start"; partial: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| { type: "done"; reason: Extract<StopReason, "stop" | "length" | "toolUse">; message: AssistantMessage }
	| { type: "error"; reason: Extract<StopReason, "aborted" | "error">; error: AssistantMessage };

/**
 * Compatibility settings for OpenAI-compatible completions APIs.
 * Use this to override URL-based auto-detection for custom providers.
 */
export interface OpenAICompletionsCompat {
	/** Whether the provider supports the `store` field. Default: auto-detected from URL. */
	supportsStore?: boolean;
	/** Whether the provider supports the `developer` role (vs `system`). Default: auto-detected from URL. */
	supportsDeveloperRole?: boolean;
	/** Whether the provider supports `reasoning_effort`. Default: auto-detected from URL. */
	supportsReasoningEffort?: boolean;
	/** Whether the provider supports `stream_options: { include_usage: true }` for token usage in streaming responses. Default: true. */
	supportsUsageInStreaming?: boolean;
	/** Which field to use for max tokens. Default: auto-detected from URL. */
	maxTokensField?: "max_completion_tokens" | "max_tokens";
	/** Whether tool results require the `name` field. Default: auto-detected from URL. */
	requiresToolResultName?: boolean;
	/** Whether a user message after tool results requires an assistant message in between. Default: auto-detected from URL. */
	requiresAssistantAfterToolResult?: boolean;
	/** Whether thinking blocks must be converted to text blocks with <thinking> delimiters. Default: auto-detected from URL. */
	requiresThinkingAsText?: boolean;
	/** Whether all replayed assistant messages must include an empty reasoning_content field when reasoning is enabled. Default: auto-detected from URL. */
	requiresReasoningContentOnAssistantMessages?: boolean;
	/** Format for reasoning/thinking parameter. "openai" uses reasoning_effort, "openrouter" uses reasoning: { effort }, "deepseek" uses thinking: { type } plus reasoning_effort when supported, "together" uses reasoning: { enabled } plus reasoning_effort when supported, "zai" uses top-level enable_thinking: boolean, "qwen" uses top-level enable_thinking: boolean, "qwen-chat-template" uses chat_template_kwargs.enable_thinking, and "string-thinking" uses top-level thinking: string. Default: "openai". */
	thinkingFormat?:
		| "openai"
		| "openrouter"
		| "deepseek"
		| "together"
		| "zai"
		| "qwen"
		| "qwen-chat-template"
		| "string-thinking";
	/** Field name to route thinking token budget to (e.g., vLLM, Qwen, llama.cpp). */
	thinkingTokenBudgetField?: "thinking_token_budget" | "thinking_budget" | "thinking_budget_tokens";
	/** OpenRouter-compatible routing preferences sent as the `provider` request field. */
	openRouterRouting?: OpenRouterRouting;
	/** Vercel AI Gateway routing preferences. Only used when baseUrl points to Vercel AI Gateway. */
	vercelGatewayRouting?: VercelGatewayRouting;
	/** Whether z.ai supports top-level `tool_stream: true` for streaming tool call deltas. Default: false. */
	zaiToolStream?: boolean;
	/** Whether the provider supports the `strict` field in tool definitions. Default: true. */
	supportsStrictMode?: boolean;
	/** Cache control convention for prompt caching. "anthropic" applies Anthropic-style `cache_control` markers to the system prompt, last tool definition, and last user, assistant, or tool-result text content. */
	cacheControlFormat?: "anthropic";
	/** Whether to send known session-affinity headers (`session_id`, `x-client-request-id`, `x-session-affinity`) from `options.sessionId` when caching is enabled. Default: false. */
	sendSessionAffinityHeaders?: boolean;
	/** Header format for session affinity. OpenRouter uses `x-session-id`; `openai-nosession` omits `session_id`. Default: auto-detected. */
	sessionAffinityFormat?: SessionAffinityFormat;
	/** Whether the provider supports long prompt cache retention (`prompt_cache_retention: "24h"` or Anthropic-style `cache_control.ttl: "1h"`, depending on format). Default: true. */
	supportsLongCacheRetention?: boolean;
}

/** Compatibility settings for OpenAI Responses APIs. */
export interface OpenAIResponsesCompat {
	/** Header format for session affinity. OpenRouter uses `x-session-id`; `openai-nosession` omits `session_id`. Default: auto-detected. */
	sessionAffinityFormat?: SessionAffinityFormat;
	/** Request and replay shape expected by the Responses endpoint. Default: "openai". */
	requestFormat?: "openai" | "xai-cli";
	/** Whether the provider supports the `reasoning` request field. Default: true. */
	supportsReasoningEffort?: boolean;
	/** Whether the provider supports `prompt_cache_retention: "24h"`. Default: true. */
	supportsLongCacheRetention?: boolean;
}

/** An explicit native tool-search capability override for the model and endpoint. */
export interface NativeToolSearchCompat {
	supportsToolSearch?: boolean;
}

/** Compatibility settings for Anthropic Messages-compatible APIs. */
export interface AnthropicMessagesCompat extends NativeToolSearchCompat {
	/** Authentication header shape for Anthropic-compatible endpoints. Default: "api-key". */
	authFormat?: "api-key" | "bearer";
	/**
	 * Whether the provider accepts per-tool `eager_input_streaming`.
	 * When false, the Anthropic provider omits `tools[].eager_input_streaming`
	 * and sends the legacy `fine-grained-tool-streaming-2025-05-14` beta header
	 * for tool-enabled requests.
	 * Default: true.
	 */
	supportsEagerToolInputStreaming?: boolean;
	/** Whether the provider supports Anthropic long cache retention (`cache_control.ttl: "1h"`). Default: true. */
	supportsLongCacheRetention?: boolean;
	/**
	 * Whether to send the `x-session-affinity` header from `options.sessionId`
	 * when caching is enabled. Required for providers like Fireworks that use
	 * session affinity for prompt cache routing (requests to the same replica
	 * maximize cache hits).
	 * Default: false.
	 */
	sendSessionAffinityHeaders?: boolean;
	/**
	 * Whether the provider supports Anthropic-style `cache_control` markers on
	 * tool definitions. When false, `cache_control` is omitted from tool params.
	 * Some Anthropic-compatible providers (e.g., Fireworks) do not support this
	 * field on tools and may reject or ignore it.
	 * Default: true.
	 */
	supportsCacheControlOnTools?: boolean;
	/**
	 * Whether the model accepts the Anthropic `temperature` request field.
	 * Claude Opus 4.7+ rejects non-default temperature values.
	 * Default: true.
	 */
	supportsTemperature?: boolean;
	/**
	 * Whether to force adaptive thinking (`thinking.type: "adaptive"` plus
	 * `output_config.effort`) regardless of the model id. Built-in models that
	 * require adaptive thinking set this in generated metadata. Custom
	 * Anthropic-compatible providers can set this to `true` for any model whose
	 * upstream requires the adaptive format. Set to `false` to
	 * opt out on overridden built-in models.
	 * Default: false.
	 */
	forceAdaptiveThinking?: boolean;
	/** Whether to replay empty thinking signatures as `signature: ""` instead of converting thinking to text. Default: false. */
	allowEmptySignature?: boolean;
}

/**
 * OpenRouter provider routing preferences.
 * Controls which upstream providers OpenRouter routes requests to.
 * Sent as the `provider` field in the OpenRouter API request body.
 * @see https://openrouter.ai/docs/guides/routing/provider-selection
 */
export interface OpenRouterRouting {
	/** Whether to allow backup providers to serve requests. Default: true. */
	allow_fallbacks?: boolean;
	/** Whether to filter providers to only those that support all parameters in the request. Default: false. */
	require_parameters?: boolean;
	/** Data collection setting. "allow" (default): allow providers that may store/train on data. "deny": only use providers that don't collect user data. */
	data_collection?: "deny" | "allow";
	/** Whether to restrict routing to only ZDR (Zero Data Retention) endpoints. */
	zdr?: boolean;
	/** Whether to restrict routing to only models that allow text distillation. */
	enforce_distillable_text?: boolean;
	/** An ordered list of provider names/slugs to try in sequence, falling back to the next if unavailable. */
	order?: string[];
	/** List of provider names/slugs to exclusively allow for this request. */
	only?: string[];
	/** List of provider names/slugs to skip for this request. */
	ignore?: string[];
	/** A list of quantization levels to filter providers by (e.g., ["fp16", "bf16", "fp8", "fp6", "int8", "int4", "fp4", "fp32"]). */
	quantizations?: string[];
	/** Sorting strategy. Can be a string (e.g., "price", "throughput", "latency") or an object with `by` and `partition`. */
	sort?:
		| string
		| {
				/** The sorting metric: "price", "throughput", "latency". */
				by?: string;
				/** Partitioning strategy: "model" (default) or "none". */
				partition?: string | null;
		  };
	/** Maximum price per million tokens (USD). */
	max_price?: {
		/** Price per million prompt tokens. */
		prompt?: number | string;
		/** Price per million completion tokens. */
		completion?: number | string;
		/** Price per image. */
		image?: number | string;
		/** Price per audio unit. */
		audio?: number | string;
		/** Price per request. */
		request?: number | string;
	};
	/** Preferred minimum throughput (tokens/second). Can be a number (applies to p50) or an object with percentile-specific cutoffs. */
	preferred_min_throughput?:
		| number
		| {
				/** Minimum tokens/second at the 50th percentile. */
				p50?: number;
				/** Minimum tokens/second at the 75th percentile. */
				p75?: number;
				/** Minimum tokens/second at the 90th percentile. */
				p90?: number;
				/** Minimum tokens/second at the 99th percentile. */
				p99?: number;
		  };
	/** Preferred maximum latency (seconds). Can be a number (applies to p50) or an object with percentile-specific cutoffs. */
	preferred_max_latency?:
		| number
		| {
				/** Maximum latency in seconds at the 50th percentile. */
				p50?: number;
				/** Maximum latency in seconds at the 75th percentile. */
				p75?: number;
				/** Maximum latency in seconds at the 90th percentile. */
				p90?: number;
				/** Maximum latency in seconds at the 99th percentile. */
				p99?: number;
		  };
}

/**
 * Vercel AI Gateway routing preferences.
 * Controls which upstream providers the gateway routes requests to.
 * @see https://vercel.com/docs/ai-gateway/models-and-providers/provider-options
 */
export interface VercelGatewayRouting {
	/** List of provider slugs to exclusively use for this request (e.g., ["bedrock", "anthropic"]). */
	only?: string[];
	/** List of provider slugs to try in order (e.g., ["anthropic", "openai"]). */
	order?: string[];
}

export interface ModelCostTier {
	inputTokensAbove: number;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export interface ModelCost {
	input: number; // $/million tokens
	output: number; // $/million tokens
	cacheRead: number; // $/million tokens
	cacheWrite: number; // $/million tokens
	tiers?: ModelCostTier[];
}

// Model interface for the unified model system
export interface Model<TApi extends Api> {
	id: string;
	name: string;
	api: TApi;
	provider: Provider;
	baseUrl: string;
	reasoning: boolean;
	/** Model-specific reasoning level used when callers do not choose one explicitly. */
	defaultThinkingLevel?: ThinkingLevel;
	/**
	 * Maps pi thinking levels to provider/model-specific values.
	 * Missing keys use provider defaults. null marks a level as unsupported.
	 */
	thinkingLevelMap?: ThinkingLevelMap;
	/** Custom token budgets for thinking levels (token-based providers only) */
	thinkingBudgets?: ThinkingBudgets;
	/** Custom sampling parameters (top_p, top_k, min_p, repetition_penalty) merged after named fields. */
	samplingParams?: Record<string, unknown>;
	/** Use the ChatGPT Codex Responses Lite request framing for this model. */
	openaiResponsesLite?: boolean;
	/** Explicit ChatGPT Codex access program selected for this model; account entitlement remains server-owned. */
	openaiCodexAccessProgram?: OpenAICodexCyberAccessProgram;
	/** Advertised processing tiers. Missing metadata is distinct from an explicitly empty list. */
	serviceTiers?: readonly ModelServiceTier[];
	/** Provider-declared alternative IDs for this canonical catalog row, scoped to its provider. */
	catalogAliases?: readonly string[];
	/** Hidden by the provider's public client catalog, included by local opt-in only. */
	catalogHidden?: true;
	/** Public catalog plan label for display only. A listed model conveys no account entitlement. */
	catalogMinimumPlan?: string;
	defaultServiceTier?: string;
	/** Optional full-request pricing tier activated by total input tokens above a threshold. */
	longContextPricing?: {
		thresholdTokens: number;
		inputMultiplier: number;
		outputMultiplier: number;
	};
	input: ("text" | "image")[];
	/**
	 * Optional list of image MIME types this model accepts. When omitted, providers
	 * that support images preserve all image blocks.
	 */
	supportedImageMimeTypes?: string[];
	cost: ModelCost;
	/** True when rates are incomplete or include zero placeholders for unavailable prices. */
	costDefaulted?: boolean;
	contextWindow: number;
	/**
	 * True when `contextWindow` was filled from a registry default because the model's own definition
	 * declared none. A defaulted window is a placeholder, not metadata; absent means it was declared.
	 */
	contextWindowDefaulted?: boolean;
	/**
	 * True when a user-configured model declares nothing about its tool-call transport
	 * (`textToolCallProtocol` unset), so native tool calling is neither advertised nor denied. Absent
	 * means the tool-call path is declared: by the built-in catalog, or by an explicit
	 * `textToolCallProtocol`.
	 */
	toolCallingUndeclared?: boolean;
	/**
	 * Optional usage threshold where auto-compaction should trigger for this model.
	 * Use this when a provider has a cost or quality boundary before the hard context window.
	 */
	autoCompactionTriggerTokens?: number;
	/** Use the text tool-call protocol instead of native provider tool calls for this model. */
	textToolCallProtocol?: boolean;
	maxTokens: number;
	headers?: Record<string, string>;
	/** Compatibility overrides for OpenAI-compatible APIs. If not set, auto-detected from baseUrl. */
	compat?: TApi extends "openai-completions"
		? OpenAICompletionsCompat
		: TApi extends "openai-responses"
			? OpenAIResponsesCompat
			: TApi extends "anthropic-messages"
				? AnthropicMessagesCompat
				: TApi extends "openai-codex-responses"
					? NativeToolSearchCompat
					: never;
	/**
	 * The model family a gateway provider forwards this model to, when the gateway serves several
	 * (Antigravity serves Google, Anthropic and OpenAI models through one Gemini-shaped API). Request
	 * details that the upstream reads differently follow it.
	 */
	upstream?: "google" | "anthropic" | "openai";
	/**
	 * What the model is for. Absent is a conversational model; `judge` is a System One engine that
	 * answers typed questions (TypeSafe's Jev) and is never allocated to a conversation.
	 */
	kind?: "judge";
}

export interface ImagesModel<TApi extends ImagesApi>
	extends Omit<Model<Api>, "api" | "provider" | "reasoning" | "contextWindow" | "maxTokens" | "compat"> {
	api: TApi;
	provider: ImagesProvider;
	output: ("text" | "image")[];
}

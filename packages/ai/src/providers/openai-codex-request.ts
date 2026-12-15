/** Builds the shared Codex request for HTTP, WebSocket and incremental history sends. */
import type { Tool as OpenAITool, ResponseInput, ResponseInputItem } from "openai/resources/responses/responses.js";
import type { Api, Context, Model, ServiceTier, StreamOptions, ThinkingLevel } from "../types.ts";
import { withCodexLitePreamble } from "./openai-codex-lite-input.ts";
import { type CodexToolSurface, convertCodexTools } from "./openai-codex-tool-surface.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import { buildResponsesHistory, buildResponsesInstructions } from "./openai-responses-shared.ts";

export const CODEX_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);

export interface OpenAICodexResponsesOptions extends StreamOptions {
	reasoningEffort?: "none" | ThinkingLevel;
	reasoningSummary?: "auto" | "concise" | "detailed" | "off" | "on" | null;
	textVerbosity?: "low" | "medium" | "high";
	toolChoice?: "auto" | "none" | "required";
}

export interface RequestBody {
	model: string;
	store?: boolean;
	stream?: boolean;
	instructions?: string;
	previous_response_id?: string;
	input?: ResponseInput;
	tools?: OpenAITool[];
	tool_choice?: OpenAICodexResponsesOptions["toolChoice"];
	parallel_tool_calls?: boolean;
	temperature?: number;
	reasoning?: { effort?: string; summary?: string; context?: "auto" | "current_turn" | "all_turns" };
	service_tier?: ServiceTier;
	text?: { verbosity?: string };
	include?: string[];
	prompt_cache_key?: string;
	client_metadata?: Record<string, string>;
	access_programs?: { cyber: NonNullable<Model<Api>["openaiCodexAccessProgram"]> };
	[key: string]: unknown;
}

export function buildRequestBody(
	model: Model<"openai-codex-responses">,
	context: Context,
	toolSurface: CodexToolSurface,
	options: OpenAICodexResponsesOptions | undefined,
	cacheSessionId: string | undefined,
): RequestBody {
	const lite = model.openaiResponsesLite === true;
	const { toolNameMap, toolSearch } = toolSurface;
	const messages = buildResponsesHistory(model, context, CODEX_TOOL_CALL_PROVIDERS, toolNameMap, options?.onPayload, {
		imageDetail: lite ? null : "auto",
		includeMessageType: lite,
		toolSearch,
	});
	const configuredInstructions = buildResponsesInstructions(context);
	const instructions = configuredInstructions || "You are a helpful assistant.";
	const tools = convertCodexTools(toolSurface, lite);
	const input: ResponseInput = lite
		? withCodexLitePreamble(messages, [
				{
					type: "additional_tools",
					role: "developer",
					tools,
				} satisfies ResponseInputItem.AdditionalTools,
				...(configuredInstructions
					? [
							{
								type: "message" as const,
								role: "developer" as const,
								content: [{ type: "input_text" as const, text: configuredInstructions }],
							} satisfies ResponseInputItem.Message,
						]
					: []),
			])
		: messages;

	const body: RequestBody = {
		model: model.id,
		store: false,
		stream: true,
		...(lite ? {} : { instructions }),
		input,
		text: { verbosity: options?.textVerbosity || "low" },
		include: ["reasoning.encrypted_content"],
		prompt_cache_key:
			options?.cacheRetention === "none"
				? undefined
				: (clampOpenAIPromptCacheKey(options?.promptCacheKey) ?? cacheSessionId),
		tool_choice: options?.toolChoice ?? "auto",
		parallel_tool_calls: !lite,
		...(model.openaiCodexAccessProgram ? { access_programs: { cyber: model.openaiCodexAccessProgram } } : {}),
	};

	if (options?.temperature !== undefined) {
		body.temperature = options.temperature;
	}

	// "default" is the explicit standard choice, not a tier the backend knows: standard is the absence of the field, as in Codex.
	if (options?.serviceTier !== undefined && options.serviceTier !== "default") {
		body.service_tier = options.serviceTier;
	}

	if (!lite && tools.length > 0) {
		body.tools = tools;
	}

	const requestedEffort =
		options?.reasoningEffort ??
		(lite && model.defaultThinkingLevel !== "persistent" ? model.defaultThinkingLevel : undefined);
	if (requestedEffort !== undefined) {
		const reasoningDisabled = requestedEffort === "none";
		const effort = reasoningDisabled
			? (model.thinkingLevelMap?.off ?? "none")
			: (model.thinkingLevelMap?.[requestedEffort] ?? requestedEffort);
		if (effort !== null) {
			body.reasoning = {
				effort,
				...(!reasoningDisabled && options?.reasoningSummary !== null
					? { summary: options?.reasoningSummary ?? "auto" }
					: {}),
				...(lite ? { context: options?.reasoningContext ?? "all_turns" } : {}),
			};
		}
	} else if (model.reasoning && model.thinkingLevelMap?.off !== null) {
		// No effort requested: say "off" explicitly. Left unset, the Codex backend applies its own
		// default effort (medium), so a request nobody asked to reason on paid for reasoning anyway.
		// Hand-ported from upstream e86102f18 (#9191).
		body.reasoning = {
			effort: model.thinkingLevelMap?.off ?? "none",
			...(lite ? { context: options?.reasoningContext ?? "all_turns" } : {}),
		};
	}

	return body;
}

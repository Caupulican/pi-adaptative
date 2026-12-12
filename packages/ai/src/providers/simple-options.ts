import type { Api, Model, SimpleStreamOptions, StreamOptions, ThinkingBudgets, ThinkingLevel } from "../types.ts";

export function buildBaseOptions(_model: Model<Api>, options?: SimpleStreamOptions, apiKey?: string): StreamOptions {
	return {
		temperature: options?.temperature,
		maxTokens: options?.maxTokens,
		signal: options?.signal,
		apiKey: apiKey || options?.apiKey,
		providerAccountKey: options?.providerAccountKey,
		providerRequestContext: options?.providerRequestContext,
		transport: options?.transport,
		serviceTier: options?.serviceTier,
		cacheRetention: options?.cacheRetention,
		reasoningMode: options?.reasoningMode,
		reasoningContext: options?.reasoningContext,
		promptCacheOptions: options?.promptCacheOptions,
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
		transportSessionId: options?.transportSessionId,
		headers: options?.headers,
		credentialHeaders: options?.credentialHeaders,
		credentialHeadersFor: options?.credentialHeadersFor,
		onPayload: options?.onPayload,
		onResponse: options?.onResponse,
		timeoutMs: options?.timeoutMs,
		websocketConnectTimeoutMs: options?.websocketConnectTimeoutMs,
		maxRetries: options?.maxRetries,
		maxRetryDelayMs: options?.maxRetryDelayMs,
		metadata: options?.metadata,
		interactionMode: options?.interactionMode,
		onInteractiveAuthRecovery: options?.onInteractiveAuthRecovery,
		onAuthRejection: options?.onAuthRejection,
	};
}

export function clampReasoning(effort: ThinkingLevel | undefined): keyof ThinkingBudgets | undefined {
	return effort === "xhigh" || effort === "max" || effort === "ultra" || effort === "persistent" ? "high" : effort;
}

const defaultBudgets = { minimal: 1024, low: 2048, medium: 8192, high: 16384 };

export function thinkingBudgetForLevel(effort: ThinkingLevel, budgets?: ThinkingBudgets): number {
	const level = clampReasoning(effort)!;
	return budgets?.[level] ?? defaultBudgets[level];
}

export function adjustMaxTokensForThinking(
	// Undefined means no explicit caller cap. Use the model cap and fit thinking inside it.
	baseMaxTokens: number | undefined,
	modelMaxTokens: number,
	reasoningLevel: ThinkingLevel,
	customBudgets?: ThinkingBudgets,
): { maxTokens: number; thinkingBudget: number } {
	const minOutputTokens = 1024;
	let thinkingBudget = thinkingBudgetForLevel(reasoningLevel, customBudgets);
	const maxTokens =
		baseMaxTokens === undefined ? modelMaxTokens : Math.min(baseMaxTokens + thinkingBudget, modelMaxTokens);

	if (maxTokens <= thinkingBudget) {
		thinkingBudget = Math.max(0, maxTokens - minOutputTokens);
	}

	return { maxTokens, thinkingBudget };
}

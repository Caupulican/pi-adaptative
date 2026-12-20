/**
 * Anthropic OAuth request ownership: authentication detection, query selection, deterministic header
 * merging and the Claude Code subscription identity/session headers.
 */

import type { ProviderRequestContext } from "../utils/oauth/types.ts";
import { isAccountHeaderValue } from "./account-request.ts";
import type { AnthropicCompatibilitySnapshot } from "./anthropic-identity.ts";

const ANTHROPIC_OAUTH_CONTEXT = Object.freeze({ provider: "anthropic", authentication: "oauth" } as const);

export function mergeAnthropicHeaders(
	...headerSources: (Record<string, string | null> | undefined)[]
): Record<string, string | null> {
	return Object.assign({}, ...headerSources.filter((headers) => headers !== undefined));
}

/** The credential owner, rather than token spelling, marks stored Anthropic subscription OAuth. */
export function anthropicOAuthRequestContext(): ProviderRequestContext {
	return ANTHROPIC_OAUTH_CONTEXT;
}

export function resolveAnthropicOAuthAuthentication(
	context: ProviderRequestContext | undefined,
	accessToken: string,
): boolean {
	if (context !== undefined) {
		if (context.provider !== "anthropic" || context.authentication !== "oauth") {
			throw new Error("Invalid Anthropic account session; resolve credentials again");
		}
		return true;
	}
	// Raw overrides have no credential record. Match Claude Code's bounded environment-token check.
	return accessToken.startsWith("sk-ant-oat");
}

/** Select the beta Messages route only for Pi-owned OAuth against the direct Anthropic API. */
export function anthropicOAuthMessagesQuery(
	provider: string,
	baseUrl: string,
	isOAuth: boolean,
): { beta: "true" } | undefined {
	const direct = baseUrl === "https://api.anthropic.com" || baseUrl === "https://api.anthropic.com/";
	return isOAuth && provider === "anthropic" && direct ? { beta: "true" } : undefined;
}

/**
 * System blocks of a subscription request; Claude Code attributes each request ahead of every other block.
 * shortcut: version, entry point and first-party constant only, without Claude Code's binary-derived
 * version suffix or per-request session fields.
 */
export function anthropicOAuthSystemBlocks<C>(
	version: string,
	systemPrompt: string | undefined,
	cacheControl: C | undefined,
): { type: "text"; text: string; cache_control?: C }[] {
	const block = (text: string, cached = true) => ({
		type: "text" as const,
		text,
		...(cached && cacheControl ? { cache_control: cacheControl } : {}),
	});
	// The caller's following marker already caches the identity block.
	return [
		block(`x-anthropic-billing-header: cc_version=${version}; cc_entrypoint=cli; cch=00000;`, false),
		block("You are Claude Code, Anthropic's official CLI for Claude.", !systemPrompt),
		...(systemPrompt ? [block(systemPrompt)] : []),
	];
}

export function buildAnthropicOAuthHeaders(
	betaFeatures: readonly string[],
	userAgent: string,
	sessionId?: string,
): Record<string, string> {
	const headers: Record<string, string> = {
		accept: "application/json",
		"anthropic-dangerous-direct-browser-access": "true",
		"anthropic-beta": ["claude-code-20250219", "oauth-2025-04-20", ...betaFeatures].join(","),
		"user-agent": userAgent,
		"x-app": "cli",
	};

	if (isAccountHeaderValue(sessionId, 200)) {
		headers["X-Claude-Code-Session-Id"] = sessionId;
	}

	return headers;
}

/** Build the SDK boundary options and reviewed identity as one OAuth-owned snapshot. */
export async function buildAnthropicOAuthClientOptions(input: {
	accessToken: string;
	baseUrl: string;
	betaFeatures: readonly string[];
	modelHeaders?: Record<string, string>;
	optionsHeaders?: Record<string, string>;
	sessionId?: string;
	getCompatibility: () => Promise<AnthropicCompatibilitySnapshot>;
}): Promise<{
	compatibility: AnthropicCompatibilitySnapshot;
	options: {
		apiKey: null;
		authToken: string;
		baseURL: string;
		defaultHeaders: Record<string, string>;
	};
}> {
	const compatibility = await input.getCompatibility();
	return {
		compatibility,
		options: {
			apiKey: null,
			authToken: input.accessToken,
			baseURL: input.baseUrl,
			defaultHeaders: {
				...buildAnthropicOAuthHeaders(
					input.betaFeatures,
					compatibility.identity.messagesUserAgent,
					input.sessionId,
				),
				...input.modelHeaders,
				...input.optionsHeaders,
			},
		},
	};
}

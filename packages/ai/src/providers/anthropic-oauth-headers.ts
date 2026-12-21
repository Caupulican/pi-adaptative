/** Anthropic OAuth request ownership: authentication detection, query selection, the request's system
 * blocks and the Claude Code subscription identity/session headers. */

import type { ProviderRequestContext } from "../utils/oauth/types.ts";
import { isAccountHeaderValue } from "./account-request.ts";
import type { AnthropicCompatibilitySnapshot } from "./anthropic-identity.ts";

/** The credential owner, rather than token spelling, marks stored Anthropic subscription OAuth. */
export const ANTHROPIC_OAUTH_CONTEXT = Object.freeze({ provider: "anthropic", authentication: "oauth" } as const);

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

/** Anthropic's own API base, with or without the trailing slash. */
export const isDirectAnthropicBaseUrl = (baseUrl: string) =>
	baseUrl === "https://api.anthropic.com" || baseUrl === "https://api.anthropic.com/";

/** Claude Code's version suffix: the first three hex characters of the SHA-256 of the salt `59cf53e54c78`
 * (2.1.337 and 2.1.353), the characters at positions 4, 7 and 20 of the first user text (`0` when absent)
 * and the version. Verified against captured 2.1.353 requests. */
function claudeVersionFingerprint(
	messages: readonly { role?: string; content?: string | { type?: string; text?: unknown }[] }[] | undefined,
	version: string,
): string {
	const content = messages?.find((message) => message.role === "user")?.content;
	const text = typeof content === "string" ? content : content?.find((part) => part.type === "text")?.text;
	const characters = [4, 7, 20].map((index) => (typeof text === "string" ? text[index] : "") || "0").join("");
	// Loaded at call time: a static import would put a built-in module into the browser bundle.
	const { createHash } = process.getBuiltinModule("node:crypto");
	return createHash("sha256").update(`59cf53e54c78${characters}${version}`).digest("hex").slice(0, 3);
}

/** System blocks of a request. A stored credential or the direct API is attributed and leads with Claude Code's
 * attribution block; a raw token sent elsewhere keeps the identity block only.
 * shortcut: `cch` stays the 2.1.337 constant and the session fields stay omitted; 2.1.353 sends a
 * five-hex `cch` per process whose rule is unknown. Upgrade when that rule is established. */
export function anthropicSystemBlocks<C>(
	created:
		| { isOAuthToken: false }
		| { isOAuthToken: true; attributed: boolean; compatibility: { identity: { version: string } } },
	messages: readonly { role?: string; content?: string | { type?: string; text?: unknown }[] }[] | undefined,
	systemPrompt: string | undefined,
	cacheControl: C | undefined,
): { type: "text"; text: string; cache_control?: C }[] | undefined {
	const block = (text: string, cached = true) => ({
		type: "text" as const,
		text,
		...(cached && cacheControl ? { cache_control: cacheControl } : {}),
	});
	// Keep the system and its preceding tools warm across changes in the turn history.
	if (!created.isOAuthToken) return systemPrompt ? [block(systemPrompt)] : undefined;
	const version = created.compatibility.identity.version;
	const fingerprint = created.attributed ? claudeVersionFingerprint(messages, version) : undefined;
	const attribution =
		fingerprint && `x-anthropic-billing-header: cc_version=${version}.${fingerprint}; cc_entrypoint=cli; cch=00000;`;
	// The caller's following marker already caches the attribution and identity blocks.
	return [
		...(attribution ? [block(attribution, false)] : []),
		block("You are Claude Code, Anthropic's official CLI for Claude.", !systemPrompt),
		...(systemPrompt ? [block(systemPrompt)] : []),
	];
}

export function buildAnthropicOAuthHeaders(
	betaFeatures: readonly string[],
	userAgent: string,
	sessionId?: string,
): Record<string, string> {
	return {
		accept: "application/json",
		"anthropic-dangerous-direct-browser-access": "true",
		"anthropic-beta": ["claude-code-20250219", "oauth-2025-04-20", ...betaFeatures].join(","),
		"user-agent": userAgent,
		"x-app": "cli",
		...(isAccountHeaderValue(sessionId, 200) ? { "X-Claude-Code-Session-Id": sessionId } : {}),
	};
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

/** Command Code native session and thread identities, and its compatible conversation routes. */
import type { Api, StreamOptions } from "../types.ts";
import { uuidv7 } from "../utils/uuid.ts";
import { COMMAND_CODE_BASE_URL } from "./command-code-catalog.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isCommandCodeThreadId(value: string): boolean {
	return UUID.test(value);
}

function formatDeterministicUuid(bytes: Uint8Array): string {
	const copy = bytes.slice(0, 16);
	copy[6] = (copy[6]! & 0x0f) | 0x50;
	copy[8] = (copy[8]! & 0x3f) | 0x80;
	const hex = Array.from(copy, (byte) => byte.toString(16).padStart(2, "0"));
	return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
}

function fallbackSessionDigest(input: string): Uint8Array {
	const bytes = new Uint8Array(16);
	const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
	for (let lane = 0; lane < 4; lane++) {
		let hash = seeds[lane]!;
		for (let index = 0; index < input.length; index++) {
			hash ^= input.charCodeAt(index) + lane * 31;
			hash = Math.imul(hash, 0x01000193) >>> 0;
		}
		bytes[lane * 4] = (hash >>> 24) & 0xff;
		bytes[lane * 4 + 1] = (hash >>> 16) & 0xff;
		bytes[lane * 4 + 2] = (hash >>> 8) & 0xff;
		bytes[lane * 4 + 3] = hash & 0xff;
	}
	return bytes;
}

/** Keep existing UUIDs and derive portable wire IDs for opaque host labels. An unowned call is a single turn. */
export async function resolveCommandCodeSessionId(sessionId?: string): Promise<string> {
	const trimmed = sessionId?.trim();
	if (!trimmed) return globalThis.crypto?.randomUUID?.() ?? uuidv7(); // the client starts an unowned session with UUIDv4
	if (isCommandCodeThreadId(trimmed)) return trimmed;
	const subtle = globalThis.crypto?.subtle;
	const digest = subtle
		? new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(`command-code-session:${trimmed}`)))
		: fallbackSessionDigest(trimmed);
	return formatDeterministicUuid(digest);
}

const COMMAND_CODE_SESSION_HEADER = "CommandCode-Session-Id";
const SESSION_HEADER_KEY = COMMAND_CODE_SESSION_HEADER.toLowerCase();
const AFFINITY_HEADERS = new Set(["x-session-id", "session_id", "x-client-request-id", "x-session-affinity"]);

function isPrintableSessionId(value: string | null | undefined): value is string {
	return !!value && value.length <= 256 && !/[^ -~]/.test(value);
}

/** Match the SDK's text base URL, never a provider alias, custom proxy or lookalike host. */
export function isCommandCodeCompatibleEndpoint(api: Api, baseUrl: string): boolean {
	if (api !== "openai-completions" && api !== "openai-responses" && api !== "anthropic-messages") return false;
	if (!baseUrl || !/commandcode\.ai/i.test(baseUrl) || !URL.canParse(baseUrl)) return false;
	const url = new URL(baseUrl);
	if (url.origin !== COMMAND_CODE_BASE_URL || url.username || url.password || url.search || url.hash) return false;
	const path = url.pathname.replace(/\/+$/, "");
	// The Messages SDK appends /v1/messages. Both OpenAI clients append paths below /v1.
	return api === "anthropic-messages"
		? path === "/provider" || path === "/inference"
		: path === "/provider/v1" || path === "/inference/v1";
}

/** The SDK validates defaults before applying request headers. Only inspect Pi's own freshly merged defaults. */
export function prepareCommandCodeDefaults(api: Api, baseUrl: string, headers: Record<string, string | null>): void {
	const native = api === "command-code-generate";
	if (!native && !isCommandCodeCompatibleEndpoint(api, baseUrl)) return;
	for (const name of Object.keys(headers)) {
		const key = name.toLowerCase();
		if (
			key === SESSION_HEADER_KEY ||
			(native && key === "x-session-id") ||
			(AFFINITY_HEADERS.has(key) && !isPrintableSessionId(headers[name]))
		)
			delete headers[name];
	}
}

function explicitSessionHeader(headers: Record<string, string> | undefined): string | undefined {
	if (!headers) return undefined;
	const name = Object.keys(headers).find((key) => key.toLowerCase() === SESSION_HEADER_KEY);
	return name ? headers[name]?.trim() || undefined : undefined;
}

async function compatibleHeaders(options?: StreamOptions, modelHeaders?: Record<string, string>) {
	const id =
		options?.transportSessionId?.trim() ||
		options?.sessionId?.trim() ||
		explicitSessionHeader(options?.headers) ||
		explicitSessionHeader(modelHeaders);
	const value = isPrintableSessionId(id) ? id : await resolveCommandCodeSessionId(id);
	return { [COMMAND_CODE_SESSION_HEADER]: value };
}

/** Pin identity across retries, but check each actual SDK client, including replacements after auth recovery. */
export function prepareCommandCodeSessionHeaders(
	api: Api,
	options?: StreamOptions,
	modelHeaders?: Record<string, string>,
) {
	let headers: ReturnType<typeof compatibleHeaders> | undefined;
	return (baseUrl: string) => {
		if (!isCommandCodeCompatibleEndpoint(api, baseUrl)) return undefined;
		headers ??= compatibleHeaders(options, modelHeaders);
		return headers;
	};
}

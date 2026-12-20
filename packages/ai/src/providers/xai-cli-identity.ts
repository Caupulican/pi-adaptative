import type * as NodeZlib from "node:zlib";
import type { AssistantMessage } from "../types.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { XAI_CLIENT_CONFIG } from "./xai-client-config.generated.ts";

export const XAI_CLI_PROXY_BASE_URL = "https://cli-chat-proxy.grok.com/v1";
export const XAI_CLI_VERSION_HEADERS = { "x-grok-client-version": XAI_CLIENT_CONFIG.version } as const;
export const XAI_ZSTD_MIN_BYTES = 65_536;
export const XAI_ZSTD_LEVEL = 3;

const getRandomUUID = (): string => globalThis.crypto.randomUUID();
let agentId: string | undefined;
const readEnv = (name: string): string | undefined => (typeof process === "undefined" ? undefined : process.env[name]);
const XAI_COMPRESSION_HOSTS = new Set(["cli-chat-proxy.grok.com", "api.x.ai"]);
const XAI_COMPRESSION_DISABLE_ENV = [
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"ALL_PROXY",
	"https_proxy",
	"http_proxy",
	"all_proxy",
	"GROK_EXTRA_CA_BUNDLE",
	"NODE_EXTRA_CA_CERTS",
] as const;

/** Exact reviewed Grok CLI images: a reported version alone cannot admit unreviewed OAuth or request headers. */
export const REVIEWED_XAI_INSTALLATIONS = Object.freeze([
	Object.freeze({ version: "1.0.62", sha256: "2a46d9e4d7ebd7a9cff7f95716714b19dad5f21dd2a497822400b1fb128969aa" }),
	Object.freeze({ version: "1.0.70", sha256: "22d281c5964c5444147328096ba2a221f3f0874c6858e27c825656a80f6e58e9" }),
	Object.freeze({ version: "1.0.77", sha256: "b702950aa5827d855e493278ab6215a4e0f5bceb5bba6c6243a9f55cdd143b0a" }),
	Object.freeze({ version: "1.0.85", sha256: "a8302a0651289f8b6e6cd519977c8cf7941ba2ad7dce6c674cd2a7b34cb4eb66" }),
	Object.freeze({ version: "1.0.92", sha256: "add4d201dbf2c0bd6077a36feb55a76939de30bae48dbb06f16b2307d38ceacb" }),
	Object.freeze({ version: "1.0.96", sha256: "1b4b99dd057eed06065988c046f3045bb3da27f698cc9a2e5d1f934b08f5ea1f" }),
	Object.freeze({ version: "1.0.106", sha256: "73e6e0dcb737e85ead1f463073fae12662262493e4bbc4df5368042ae0bfa1cd" }),
	Object.freeze({ version: "1.0.112", sha256: "ceafd11e39f97a608b7ff467bc7830a4f2102ae5ca2465445f032c12e2233145" }),
	Object.freeze({ version: "1.0.116", sha256: "96b7d436d7405eb8b4da5ad5fd9f97c900b8d63175682aa41db119a5ec1c29c0" }),
]);

export const xaiAgentId = (): string => (agentId ??= getRandomUUID());
export const xaiDeploymentId = (): string | undefined => readEnv("GROK_DEPLOYMENT_ID")?.trim() || undefined;

/** Headers shared by Grok inference and billing requests. */
export function xaiCliHeaders(userId?: string): Record<string, string> {
	return {
		...XAI_CLI_VERSION_HEADERS,
		"X-XAI-Token-Auth": "xai-grok-cli",
		"x-grok-client-mode": "interactive",
		...(userId ? { "x-userid": userId, "x-grok-user-id": userId } : {}),
	};
}

export function isXaiRequestCompressionEnabled(baseUrl: string): boolean {
	const override = readEnv("GROK_REQUEST_COMPRESSION")?.trim().toLowerCase();
	if (override === "0" || override === "false" || override === "no" || override === "off") return false;
	if (override === "1" || override === "true" || override === "yes" || override === "on") return true;
	let host: string;
	try {
		host = new URL(baseUrl).hostname.toLowerCase();
	} catch {
		return false;
	}
	return (
		XAI_COMPRESSION_HOSTS.has(host) && !XAI_COMPRESSION_DISABLE_ENV.some((name) => Boolean(readEnv(name)?.trim()))
	);
}

function hasCallerHeader(callerHeaders: Record<string, string> | undefined, name: string): boolean {
	const target = name.toLowerCase();
	return callerHeaders ? Object.keys(callerHeaders).some((key) => key.toLowerCase() === target) : false;
}

export function wrapXaiRequestFetch(
	baseFetch: typeof fetch,
	baseUrl: string,
	callerHeaders?: Record<string, string>,
): typeof fetch {
	let attempt = 0;
	const callerReqId = hasCallerHeader(callerHeaders, "x-grok-req-id");
	const callerRetry = hasCallerHeader(callerHeaders, "x-grok-transient-retry");
	return (input, init) => {
		attempt++;
		const headers = new Headers(
			init?.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined),
		);
		if (!callerReqId && !headers.has("x-grok-req-id")) headers.set("x-grok-req-id", getRandomUUID());
		if (attempt > 1 && !callerRetry && !headers.has("x-grok-transient-retry")) {
			headers.set("x-grok-transient-retry", String(attempt - 1));
		}
		let body = init?.body;
		if (body != null && !headers.has("content-encoding") && isXaiRequestCompressionEnabled(baseUrl)) {
			const raw =
				typeof body === "string" ? new TextEncoder().encode(body) : body instanceof Uint8Array ? body : undefined;
			const zlib =
				typeof process !== "undefined" && typeof process.getBuiltinModule === "function"
					? (process.getBuiltinModule("node:zlib") as typeof NodeZlib | undefined)
					: undefined;
			if (zlib?.zstdCompressSync && raw && raw.byteLength >= XAI_ZSTD_MIN_BYTES) {
				try {
					const compressed = zlib.zstdCompressSync(raw, {
						params: { [zlib.constants.ZSTD_c_compressionLevel]: XAI_ZSTD_LEVEL },
					});
					if (compressed.byteLength < raw.byteLength) {
						body = compressed;
						headers.set("content-encoding", "zstd");
						headers.delete("content-length");
					}
				} catch {
					// Fall back to sending the original plain JSON body.
				}
			}
		}
		return baseFetch(input, { ...init, headers, ...(body !== init?.body ? { body } : {}) });
	};
}

export interface XaiResponseMetadata {
	contextWindow?: number;
	maxCompletionTokens?: number;
	modelsEtag?: string;
}

function parsePositiveIntHeader(headers: Headers, name: string): number | undefined {
	const raw = headers.get(name)?.trim();
	if (!raw || !/^\d+$/.test(raw)) return undefined;
	const value = Number.parseInt(raw, 10);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function parseXaiResponseMetadata(headers: Headers): XaiResponseMetadata | undefined {
	const contextWindow = parsePositiveIntHeader(headers, "x-grok-context-window");
	const maxCompletionTokens = parsePositiveIntHeader(headers, "x-grok-max-completion-tokens");
	const rawEtag = headers.get("x-models-etag")?.trim();
	const modelsEtag = rawEtag && rawEtag.length <= 256 && /^[\t\x20-\x7e]+$/.test(rawEtag) ? rawEtag : undefined;
	if (contextWindow === undefined && maxCompletionTokens === undefined && modelsEtag === undefined) return undefined;
	return {
		...(contextWindow !== undefined ? { contextWindow } : {}),
		...(maxCompletionTokens !== undefined ? { maxCompletionTokens } : {}),
		...(modelsEtag !== undefined ? { modelsEtag } : {}),
	};
}

export function appendXaiResponseDiagnostics(output: AssistantMessage, headers: Headers): void {
	if (output.diagnostics?.some((d) => d.type === "xai_response_metadata")) return;
	const metadata = parseXaiResponseMetadata(headers);
	if (metadata) {
		appendAssistantMessageDiagnostic(output, {
			type: "xai_response_metadata",
			timestamp: Date.now(),
			details: { ...metadata },
		});
	}
}

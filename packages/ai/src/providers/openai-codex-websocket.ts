/**
 * WebSocket connection pool, 50-minute proactive connection rotation, route fallback state, and
 * transport debug stats for the OpenAI Codex Responses adapter.
 */

import { registerSessionResourceCleanup } from "../session-resources.ts";
import { formatThrownValue } from "../utils/diagnostics.ts";
import { headersToRecord } from "../utils/headers.ts";

type DynamicImport = (specifier: string) => Promise<unknown>;
const dynamicImport: DynamicImport = (specifier) => import(specifier);

export const DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000;
export const WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE = 1009;
export const OPENAI_BETA_RESPONSES_WEBSOCKETS = "responses_websockets=2026-02-06";
export const SESSION_WEBSOCKET_CACHE_TTL_MS = 5 * 60 * 1000;
export const MAX_WEBSOCKET_CONNECTION_AGE_MS = 50 * 60 * 1000;

export type WebSocketEventType = "open" | "message" | "error" | "close";
export type WebSocketListener = (event: unknown) => void;

export interface WebSocketLike {
	close(code?: number, reason?: string): void;
	send(data: string): void;
	addEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
	removeEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
}

export interface CachedWebSocketConnection<TContinuation = unknown> {
	socket: WebSocketLike;
	connectionIdentity: string;
	createdAt: number;
	busy: boolean;
	idleTimer?: ReturnType<typeof setTimeout>;
	continuation?: TContinuation;
}

export interface OpenAICodexWebSocketDebugStats {
	requests: number;
	connectionsCreated: number;
	connectionsReused: number;
	cachedContextRequests: number;
	storeTrueRequests: number;
	fullContextRequests: number;
	deltaRequests: number;
	lastInputItems: number;
	lastDeltaInputItems?: number;
	lastPreviousResponseId?: string;
	websocketFailures: number;
	sseFallbacks: number;
	websocketFallbackActive?: boolean;
	lastWebSocketError?: string;
}

const websocketSessionCache = new Map<string, CachedWebSocketConnection<unknown>>();
const websocketDebugStats = new Map<string, OpenAICodexWebSocketDebugStats>();
type CodexRouteState = "healthy" | "retry_sse" | "unsupported";
const websocketRouteStates = new Map<string, CodexRouteState>();

export function getOrCreateWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats {
	let stats = websocketDebugStats.get(sessionId);
	if (!stats) {
		stats = {
			requests: 0,
			connectionsCreated: 0,
			connectionsReused: 0,
			cachedContextRequests: 0,
			storeTrueRequests: 0,
			fullContextRequests: 0,
			deltaRequests: 0,
			lastInputItems: 0,
			websocketFailures: 0,
			sseFallbacks: 0,
		};
		websocketDebugStats.set(sessionId, stats);
	}
	return stats;
}

export function getOpenAICodexWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats | undefined {
	const stats = websocketDebugStats.get(sessionId);
	return stats ? { ...stats } : undefined;
}

export function resetOpenAICodexWebSocketDebugStats(sessionId?: string): void {
	if (sessionId) {
		websocketDebugStats.delete(sessionId);
		websocketRouteStates.delete(sessionId);
		return;
	}
	websocketDebugStats.clear();
	websocketRouteStates.clear();
}

export function closeOpenAICodexWebSocketSessions(sessionId?: string): void {
	const closeEntry = (entry: CachedWebSocketConnection<unknown>) => {
		if (entry.idleTimer) clearTimeout(entry.idleTimer);
		closeWebSocketSilently(entry.socket, 1000, "debug_close");
	};
	if (sessionId) {
		const entry = websocketSessionCache.get(sessionId);
		if (entry) closeEntry(entry);
		websocketSessionCache.delete(sessionId);
		return;
	}
	for (const entry of websocketSessionCache.values()) {
		closeEntry(entry);
	}
	websocketSessionCache.clear();
}

registerSessionResourceCleanup(closeOpenAICodexWebSocketSessions);
// Debug stats and SSE-fallback flags are keyed per sessionId too; without this they
// outlive the session in long-running processes that switch sessions.
registerSessionResourceCleanup(resetOpenAICodexWebSocketDebugStats);

export function getCodexRouteState(sessionId: string | undefined): CodexRouteState {
	return sessionId ? (websocketRouteStates.get(sessionId) ?? "healthy") : "healthy";
}

export function isWebSocketSseFallbackActive(sessionId: string | undefined): boolean {
	return getCodexRouteState(sessionId) !== "healthy";
}

export function markSseSuccess(sessionId: string | undefined): void {
	if (!sessionId) return;
	websocketRouteStates.set(sessionId, "healthy");
	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.websocketFallbackActive = false;
}

export function recordWebSocketSseFallback(sessionId: string | undefined): void {
	if (!sessionId) return;
	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.sseFallbacks++;
	stats.websocketFallbackActive = isWebSocketSseFallbackActive(sessionId);
}

export function markCodexRouteRetrySse(sessionId: string | undefined): void {
	if (!sessionId) return;
	websocketRouteStates.set(sessionId, "retry_sse");
	getOrCreateWebSocketDebugStats(sessionId).websocketFallbackActive = true;
}

export function recordWebSocketFailure(sessionId: string | undefined, error: unknown): void {
	if (!sessionId) return;
	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.websocketFailures++;
	stats.lastWebSocketError = formatThrownValue(error);
}

type WebSocketConstructor = new (
	url: string,
	protocols?: string | string[] | { headers?: Record<string, string> },
) => WebSocketLike;

let _cachedWebsocket: WebSocketConstructor | null = null;
async function getWebSocketConstructor(): Promise<WebSocketConstructor | null> {
	if (_cachedWebsocket) return _cachedWebsocket;

	// bun doesn't respect http proxy envs, ref: https://github.com/oven-sh/bun/issues/15489
	// TODO: remove this when bun supports proxy envs in websocket.
	if (
		process?.versions?.bun &&
		(process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy)
	) {
		const m = await dynamicImport("proxy-from-env");
		const getProxyForUrl = (m as { getProxyForUrl: (url: string | object | URL) => string }).getProxyForUrl;

		_cachedWebsocket = class extends WebSocket {
			constructor(url: string | URL, options?: string | string[] | Record<string, unknown>) {
				let _opts: Record<string, unknown> = {};
				if (Array.isArray(options) || typeof options === "string") {
					_opts = { protocols: options };
				} else {
					_opts = { ...options };
				}

				const proxy = getProxyForUrl(url.toString().replace(/^wss:/, "https:").replace(/^ws:/, "http:"));
				super(url, { ..._opts, ...(proxy ? { proxy } : {}) } as any);
			}
		};
		return _cachedWebsocket;
	}

	const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
	if (typeof ctor !== "function") return null;
	return ctor as unknown as WebSocketConstructor;
}

export class WebSocketCloseError extends Error {
	readonly code?: number;
	readonly reason?: string;
	readonly wasClean?: boolean;

	constructor(message: string, options?: { code?: number; reason?: string; wasClean?: boolean }) {
		super(message);
		this.name = "WebSocketCloseError";
		this.code = options?.code;
		this.reason = options?.reason;
		this.wasClean = options?.wasClean;
	}
}

function getWebSocketReadyState(socket: WebSocketLike): number | undefined {
	const readyState = (socket as { readyState?: unknown }).readyState;
	return typeof readyState === "number" ? readyState : undefined;
}

export function isWebSocketReusable(socket: WebSocketLike): boolean {
	const readyState = getWebSocketReadyState(socket);
	// If readyState is unavailable, assume the runtime keeps it open/reusable.
	return readyState === undefined || readyState === 1;
}

function isWebSocketConnectionExpired(entry: CachedWebSocketConnection<unknown>, now = Date.now()): boolean {
	return now - entry.createdAt >= MAX_WEBSOCKET_CONNECTION_AGE_MS;
}

export function closeWebSocketSilently(socket: WebSocketLike, code = 1000, reason = "done"): void {
	try {
		socket.close(code, reason);
	} catch {}
}

function getWebSocketConnectionIdentity(url: string, headers: Headers): string {
	return JSON.stringify([url, [...headers.entries()]]);
}

function scheduleSessionWebSocketExpiry<TContinuation>(
	sessionId: string,
	entry: CachedWebSocketConnection<TContinuation>,
): void {
	if (entry.idleTimer) {
		clearTimeout(entry.idleTimer);
	}
	const timer = setTimeout(() => {
		if (entry.idleTimer !== timer) return;
		entry.idleTimer = undefined;
		if (entry.busy) return;
		closeWebSocketSilently(entry.socket, 1000, "idle_timeout");
		if (websocketSessionCache.get(sessionId) === entry) {
			websocketSessionCache.delete(sessionId);
		}
	}, SESSION_WEBSOCKET_CACHE_TTL_MS);
	entry.idleTimer = timer;
}

export function releaseSessionWebSocket<TContinuation>(
	sessionId: string,
	entry: CachedWebSocketConnection<TContinuation>,
	{ keep }: { keep?: boolean } = {},
): void {
	const expired = isWebSocketConnectionExpired(entry);
	if (!keep || !isWebSocketReusable(entry.socket) || expired || websocketSessionCache.get(sessionId) !== entry) {
		closeWebSocketSilently(entry.socket, 1000, expired ? "max_age_rotation" : "done");
		if (entry.idleTimer) {
			clearTimeout(entry.idleTimer);
			entry.idleTimer = undefined;
		}
		if (websocketSessionCache.get(sessionId) === entry) {
			websocketSessionCache.delete(sessionId);
		}
		return;
	}
	entry.busy = false;
	scheduleSessionWebSocketExpiry(sessionId, entry);
}

async function connectWebSocket(
	url: string,
	headers: Headers,
	signal?: AbortSignal,
	connectTimeoutMs = DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
): Promise<WebSocketLike> {
	const WebSocketCtor = await getWebSocketConstructor();
	if (!WebSocketCtor) {
		throw new Error("WebSocket transport is not available in this runtime");
	}

	const wsHeaders = headersToRecord(headers);
	delete wsHeaders["OpenAI-Beta"];

	return new Promise<WebSocketLike>((resolve, reject) => {
		let settled = false;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let socket: WebSocketLike;

		try {
			socket = new WebSocketCtor(url, { headers: wsHeaders });
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}

		const cleanup = () => {
			if (timeout) {
				clearTimeout(timeout);
				timeout = undefined;
			}
			socket.removeEventListener("open", onOpen);
			socket.removeEventListener("error", onError);
			socket.removeEventListener("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (error: Error, closeReason?: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (closeReason) {
				closeWebSocketSilently(socket, 1000, closeReason);
			}
			reject(error);
		};
		const onOpen: WebSocketListener = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(socket);
		};
		const onError: WebSocketListener = (event) => {
			fail(extractWebSocketError(event));
		};
		const onClose: WebSocketListener = (event) => {
			fail(extractWebSocketCloseError(event));
		};
		const onAbort = () => {
			fail(new Error("Request was aborted"), "aborted");
		};

		socket.addEventListener("open", onOpen);
		socket.addEventListener("error", onError);
		socket.addEventListener("close", onClose);
		signal?.addEventListener("abort", onAbort);

		if (connectTimeoutMs > 0) {
			timeout = setTimeout(() => {
				fail(new Error(`WebSocket connect timeout after ${connectTimeoutMs}ms`), "connect_timeout");
			}, connectTimeoutMs);
		}
		if (signal?.aborted) {
			onAbort();
		}
	});
}

export async function acquireWebSocket<TContinuation>(
	url: string,
	headers: Headers,
	sessionId: string | undefined,
	signal?: AbortSignal,
	connectTimeoutMs?: number,
): Promise<{
	socket: WebSocketLike;
	entry?: CachedWebSocketConnection<TContinuation>;
	reused: boolean;
	release: (options?: { keep?: boolean }) => void;
}> {
	if (!sessionId) {
		const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs);
		return {
			socket,
			reused: false,
			release: () => closeWebSocketSilently(socket),
		};
	}

	const connectionIdentity = getWebSocketConnectionIdentity(url, headers);
	const cached = websocketSessionCache.get(sessionId) as CachedWebSocketConnection<TContinuation> | undefined;
	if (
		cached &&
		!cached.busy &&
		(cached.connectionIdentity !== connectionIdentity || isWebSocketConnectionExpired(cached))
	) {
		releaseSessionWebSocket(sessionId, cached);
	}
	if (cached && cached.connectionIdentity === connectionIdentity && websocketSessionCache.get(sessionId) === cached) {
		if (cached.idleTimer) {
			clearTimeout(cached.idleTimer);
			cached.idleTimer = undefined;
		}
		if (!cached.busy && isWebSocketReusable(cached.socket)) {
			cached.busy = true;
			return {
				socket: cached.socket,
				entry: cached,
				reused: true,
				release: (options) => releaseSessionWebSocket(sessionId, cached, options),
			};
		}
		if (cached.busy) {
			const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs);
			return {
				socket,
				reused: false,
				release: () => {
					closeWebSocketSilently(socket);
				},
			};
		}
		if (!isWebSocketReusable(cached.socket)) {
			closeWebSocketSilently(cached.socket);
			websocketSessionCache.delete(sessionId);
		}
	}

	const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs);
	const current = websocketSessionCache.get(sessionId) as CachedWebSocketConnection<TContinuation> | undefined;
	if (current && current !== cached && current.connectionIdentity === connectionIdentity) {
		if (!current.busy && isWebSocketReusable(current.socket) && !isWebSocketConnectionExpired(current)) {
			if (current.idleTimer) {
				clearTimeout(current.idleTimer);
				current.idleTimer = undefined;
			}
			closeWebSocketSilently(socket);
			current.busy = true;
			return {
				socket: current.socket,
				entry: current,
				reused: true,
				release: (options) => releaseSessionWebSocket(sessionId, current, options),
			};
		}
		if (current.busy) {
			return {
				socket,
				reused: false,
				release: () => closeWebSocketSilently(socket),
			};
		}
		releaseSessionWebSocket(sessionId, current);
	} else if (current && current.connectionIdentity !== connectionIdentity && !current.busy) {
		releaseSessionWebSocket(sessionId, current);
	}
	const entry: CachedWebSocketConnection<TContinuation> = {
		socket,
		connectionIdentity,
		createdAt: Date.now(),
		busy: true,
	};
	websocketSessionCache.set(sessionId, entry);
	return {
		socket,
		entry,
		reused: false,
		release: (options) => releaseSessionWebSocket(sessionId, entry, options),
	};
}

export function extractWebSocketError(event: unknown): Error {
	if (event && typeof event === "object") {
		const message = "message" in event ? (event as { message?: unknown }).message : undefined;
		if (typeof message === "string" && message.length > 0) {
			return new Error(message);
		}

		const nestedError = "error" in event ? (event as { error?: unknown }).error : undefined;
		if (nestedError instanceof Error && nestedError.message.length > 0) {
			return nestedError;
		}
		if (nestedError && typeof nestedError === "object" && "message" in nestedError) {
			const nestedMessage = (nestedError as { message?: unknown }).message;
			if (typeof nestedMessage === "string" && nestedMessage.length > 0) {
				return new Error(nestedMessage);
			}
		}
	}
	return new Error("WebSocket error");
}

export function extractWebSocketCloseError(event: unknown): Error {
	if (event && typeof event === "object") {
		const code = "code" in event ? (event as { code?: unknown }).code : undefined;
		const reason = "reason" in event ? (event as { reason?: unknown }).reason : undefined;
		const wasClean = "wasClean" in event ? (event as { wasClean?: unknown }).wasClean : undefined;
		const codeText = typeof code === "number" ? ` ${code}` : "";
		let reasonText = typeof reason === "string" && reason.length > 0 ? ` ${reason}` : "";
		if (!reasonText && code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE) {
			reasonText = " message too big";
		}
		return new WebSocketCloseError(`WebSocket closed${codeText}${reasonText}`.trim(), {
			code: typeof code === "number" ? code : undefined,
			reason: typeof reason === "string" && reason.length > 0 ? reason : undefined,
			wasClean: typeof wasClean === "boolean" ? wasClean : undefined,
		});
	}
	return new Error("WebSocket closed");
}

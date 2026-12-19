/**
 * Dedicated Undici transport pool and in-flight request coalescer for System One (Jev) calls.
 * Reuses HTTP/2-capable keep-alive connections to api.typesafe.ai (or the configured endpoint origin)
 * and falls back to EnvHttpProxyAgent only when a proxy environment variable is set.
 */

import type * as Undici from "undici";
import undiciDefault from "undici";

// Both npm's CommonJS module and Bun's compatibility module expose this object as default.
// Undici's default declaration omits EnvHttpProxyAgent, which its named declaration includes.
const undici = undiciDefault as typeof Undici;

const DEFAULT_TYPESAFE_ORIGIN = "https://api.typesafe.ai";

const POOL_OPTIONS = {
	allowH2: true,
	keepAliveTimeout: 60_000,
	keepAliveMaxTimeout: 120_000,
	connections: 4,
	pipelining: 1,
} as const;

const PROXY_ENV_KEYS = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"] as const;

const originPools = new Map<string, Undici.Pool>();
let proxyAgent: Undici.EnvHttpProxyAgent | undefined;
const inFlightRequests = new Map<string, Promise<unknown>>();

function hasProxyEnv(): boolean {
	for (const key of PROXY_ENV_KEYS) {
		const value = process.env[key];
		if (value && value.trim().length > 0) return true;
	}
	return false;
}

function resolveOrigin(endpoint: string): string {
	try {
		return new URL(endpoint).origin;
	} catch {
		return DEFAULT_TYPESAFE_ORIGIN;
	}
}

function isUsableDispatcher(dispatcher: Undici.Dispatcher): boolean {
	// Bun's built-in undici stub lacks .dispatch; return undefined so fetch uses its runtime default.
	return typeof dispatcher.dispatch === "function";
}

/**
 * Returns the shared keep-alive dispatcher for the given System One endpoint.
 * Uses a dedicated undici.Pool per origin, or EnvHttpProxyAgent when proxy env vars are configured.
 */
export function getTypeSafeDispatcher(endpoint: string = DEFAULT_TYPESAFE_ORIGIN): Undici.Dispatcher | undefined {
	if (hasProxyEnv()) {
		if (!proxyAgent) {
			const candidate = new undici.EnvHttpProxyAgent({
				allowH2: true,
				keepAliveTimeout: POOL_OPTIONS.keepAliveTimeout,
				keepAliveMaxTimeout: POOL_OPTIONS.keepAliveMaxTimeout,
				proxyTunnel: true,
			});
			if (!isUsableDispatcher(candidate)) return undefined;
			proxyAgent = candidate;
		}
		return proxyAgent;
	}

	const origin = resolveOrigin(endpoint);
	const existing = originPools.get(origin);
	if (existing && !existing.closed && !existing.destroyed) {
		return existing;
	}
	const pool = new undici.Pool(origin, POOL_OPTIONS);
	if (!isUsableDispatcher(pool)) return undefined;
	originPools.set(origin, pool);
	return pool;
}

/**
 * Gracefully closes all pooled System One connections and any proxy agent.
 */
export async function closeTypeSafePool(): Promise<void> {
	const dispatchers: Undici.Dispatcher[] = [];
	for (const pool of originPools.values()) {
		dispatchers.push(pool);
	}
	originPools.clear();
	if (proxyAgent) {
		dispatchers.push(proxyAgent);
		proxyAgent = undefined;
	}
	await Promise.allSettled(
		dispatchers.map((dispatcher) => (typeof dispatcher.close === "function" ? dispatcher.close() : undefined)),
	);
}

/**
 * Coalesces concurrent identical in-flight requests keyed by `(endpoint, programHash, stateHash)`.
 * Always removes the key on settlement so subsequent requests execute fresh.
 */
export function coalesceTypeSafeRequest<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const active = inFlightRequests.get(key);
	if (active) return active as Promise<T>;
	const promise = Promise.resolve()
		.then(fn)
		.finally(() => {
			if (inFlightRequests.get(key) === promise) {
				inFlightRequests.delete(key);
			}
		});
	inFlightRequests.set(key, promise);
	return promise;
}

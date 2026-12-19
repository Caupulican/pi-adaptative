/**
 * Pure Layer 0 cache-lane identity helper: two models share a provider cache lane when they are
 * the same deployment behind the same API and endpoint.
 */

import type { Api, Model } from "@caupulican/pi-ai";
import { modelsAreEqual } from "@caupulican/pi-ai/models";

export type CacheLaneModel = Pick<Model<Api>, "provider" | "id" | "api" | "baseUrl">;

/** Two models share a provider cache lane: the same deployment behind the same API and endpoint. */
export function sameCacheLane(a: CacheLaneModel, b: CacheLaneModel): boolean {
	return modelsAreEqual(a, b) && a.api === b.api && a.baseUrl === b.baseUrl;
}

/** Pure provider cache-expiry policy metadata captured on a cache observation. */
export interface CacheExpiryPolicyRecord {
	readonly lane: string;
	readonly accountScope: string;
	readonly kind: "fixed" | "automatic" | "disabled" | "unknown";
	readonly wirePolicy: string;
	readonly capturedAt: number;
	readonly cacheTouched: boolean;
	readonly ttlMs?: number;
}

/**
 * Pure Layer 0 cache-observation record shared between context recording (L2A) and operator
 * projection storage (L3) without introducing a lateral or upward import edge.
 */
export interface CacheObservationRecord {
	readonly sessionId: string;
	readonly cwd: string;
	/** `cacheLaneKey(api, provider, modelId)`. */
	readonly lane: string;
	readonly observedAt: number;
	/** Wall time from the lane's previous response to this request; absent on a lane's first request. */
	readonly gapMs?: number;
	/** Cache-read tokens over the lane's previous prompt, in [0, 1]; absent on a lane's first request. */
	readonly retained?: number;
	readonly promptTokens: number;
	readonly cacheReadTokens: number;
	readonly prefixIntact: "true" | "false" | "unknown";
	readonly cachePolicy?: CacheExpiryPolicyRecord;
	readonly measuredCachePolicy?: CacheExpiryPolicyRecord;
	readonly divergenceKind?: string;
	/**
	 * The history lineage the request was made on: the compaction it follows, or `root` before the first
	 * one. A session's requests on one lineage are that lineage's lifetime, which ends at the next compaction.
	 */
	readonly lineage?: string;
	/**
	 * What held the lane while it idled before this request: `owner` (a person's message ended the wait),
	 * `tool` (tool results did), or `host` (a host turn). The return-gap distribution is learned per holder.
	 */
	readonly holder?: "owner" | "tool" | "host";
}

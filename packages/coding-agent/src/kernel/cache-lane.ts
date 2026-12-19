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

/**
 * Pure Layer 0 priced decision record to break (or keep) a provider cache.
 * Shared between context recording (L2A) and operator projection storage (L3).
 */
export interface CacheDecisionRecord {
	readonly sessionId: string;
	readonly cwd: string;
	readonly kind: string;
	readonly decidedAt: number;
	readonly admit: boolean;
	readonly reason: string;
	readonly savingUsd?: number;
	readonly costUsd?: number;
	readonly detail?: Readonly<Record<string, number | string>>;
}

/**
 * Pure Layer 0 applied compaction measurement record on a cache lane.
 * Shared between context recording (L2A) and operator projection storage (L3).
 */
export interface CompactionOutcomeRecord {
	readonly basis?: "compactable" | "icm_note";
	readonly sessionId: string;
	readonly lane: string;
	readonly observedAt: number;
	readonly tokensBefore: number;
	readonly tokensAfter: number;
	readonly outputTokens: number;
}

/** Pure Layer 0 summary of one recorded history lineage across sessions. */
export interface RecordedLineageRecord {
	readonly sessionId: string;
	readonly lineage: string;
	readonly requests: number;
	readonly lastObservedAt: number;
}

/**
 * Pure Layer 0 read port consumed by `core/context/cache-knowledge.ts` (L2A) and implemented
 * structurally by `DecisionLedgerStore` (L3).
 */
export interface CacheKnowledgeLedgerPort {
	returnGaps(holder: "owner" | "tool" | "host", sinceMs: number): number[];
	latestCacheObservation(
		sessionId: string,
		lane: string,
	): { observedAt: number; promptTokens: number; cachePolicy?: CacheExpiryPolicyRecord } | undefined;
	medianWorkerPrefixTokens(sinceMs: number): number | undefined;
	lineageEpisodes(): RecordedLineageRecord[];
	compactionOutcomesSince(sinceMs: number): CompactionOutcomeRecord[];
	measuredCacheObservationsForProvider(provider: string, sinceMs: number): CacheObservationRecord[];
}

/**
 * Pure Layer 0 read/write port consumed by `core/context/cache-lane-guard.ts` (L2A) and
 * implemented structurally by `DecisionLedgerStore` (L3).
 */
export interface CacheLaneLedgerPort extends CacheKnowledgeLedgerPort {
	recordCacheObservation(row: CacheObservationRecord): void;
	recordWorkerPrefix(row: { sessionId: string; lane: string; observedAt: number; prefixTokens: number }): void;
	recordCompactionOutcome(row: CompactionOutcomeRecord): void;
	recordCacheDecision(row: CacheDecisionRecord): void;
}

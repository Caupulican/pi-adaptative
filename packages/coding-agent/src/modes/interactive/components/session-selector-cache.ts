/**
 * Shared bounded LRU session-list cache with canonical root tuple keys and epoch fencing across selector instances.
 */
import { canonicalPath } from "../../../core/orchestration/orchestration-homes.ts";
import type { SessionInfo } from "../../../kernel/node.ts";

export type SessionScope = "current" | "all";
export type AllScopeMode = "flat" | "recursive";

const MAX_SELECTOR_FIRST_MESSAGE_CHARS = 1024;
const MAX_SELECTOR_ALL_MESSAGES_CHARS = 4096;
const SESSION_LIST_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const SESSION_LIST_CACHE_MAX_KEYS = 24;

interface CacheEntry {
	sessions: SessionInfo[];
	bytes: number;
}

const cacheEntries = new Map<string, CacheEntry>();
const cacheEpochs = new Map<string, number>();
const activeLoads = new Map<string, number>();
let totalCacheBytes = 0;

function bumpEpoch(key: string): number {
	const next = (cacheEpochs.get(key) ?? 0) + 1;
	cacheEpochs.set(key, next);
	return next;
}

function maybePruneEpochMetadata(key: string): void {
	if (!cacheEntries.has(key) && (activeLoads.get(key) ?? 0) === 0) {
		cacheEpochs.delete(key);
		activeLoads.delete(key);
	}
}

function clampText(text: string, maxChars: number): string {
	return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function compactSession(session: SessionInfo): SessionInfo {
	const firstMessage = clampText(session.firstMessage, MAX_SELECTOR_FIRST_MESSAGE_CHARS);
	const allMessagesText = clampText(session.allMessagesText, MAX_SELECTOR_ALL_MESSAGES_CHARS);
	if (firstMessage === session.firstMessage && allMessagesText === session.allMessagesText) return session;
	return { ...session, firstMessage, allMessagesText };
}

function estimateSessionBytes(session: SessionInfo): number {
	return (
		256 +
		(session.path.length +
			session.id.length +
			session.cwd.length +
			(session.name?.length ?? 0) +
			(session.parentSessionPath?.length ?? 0) +
			session.firstMessage.length +
			session.allMessagesText.length) *
			2
	);
}

function estimateListBytes(sessions: readonly SessionInfo[]): number {
	let bytes = 64;
	for (const session of sessions) bytes += estimateSessionBytes(session);
	return bytes;
}

function deleteCacheKey(key: string): void {
	const existing = cacheEntries.get(key);
	if (existing) {
		totalCacheBytes -= existing.bytes;
		cacheEntries.delete(key);
	}
	maybePruneEpochMetadata(key);
}

function putCacheEntry(key: string, rawSessions: readonly SessionInfo[]): void {
	deleteCacheKey(key);
	const compacted: SessionInfo[] = [];
	let bytes = 64;
	for (const item of rawSessions) {
		const compact = compactSession(item);
		const itemBytes = estimateSessionBytes(compact);
		if (bytes + itemBytes > SESSION_LIST_CACHE_MAX_BYTES && compacted.length > 0) break;
		compacted.push(compact);
		bytes += itemBytes;
	}
	if (bytes > SESSION_LIST_CACHE_MAX_BYTES) return;
	cacheEntries.set(key, { sessions: compacted, bytes });
	totalCacheBytes += bytes;

	// Evict least-recently-used keys first while respecting both key and byte ceilings.
	for (const oldestKey of cacheEntries.keys()) {
		if (cacheEntries.size <= SESSION_LIST_CACHE_MAX_KEYS && totalCacheBytes <= SESSION_LIST_CACHE_MAX_BYTES) break;
		if (oldestKey === key) continue;
		deleteCacheKey(oldestKey);
	}
}

/** Canonical tuple key isolating strategy (`flat` vs `recursive`) and delimiter-containing paths. */
export function sessionCacheKey(input: {
	agentDir: string;
	scope: SessionScope;
	cwdRoot: string;
	sessionDirRoot: string;
	allSessionDirRoot: string;
	allScopeMode: AllScopeMode;
}): string {
	const rootAgent = canonicalPath(input.agentDir);
	if (input.scope === "current") {
		return JSON.stringify(["current", rootAgent, input.cwdRoot, input.sessionDirRoot]);
	}
	return JSON.stringify([
		"all",
		input.allScopeMode,
		rootAgent,
		input.allSessionDirRoot || input.sessionDirRoot || "*",
	]);
}

export function getCachedSessionList(key: string): SessionInfo[] | undefined {
	const entry = cacheEntries.get(key);
	if (!entry) return undefined;
	// Refresh LRU recency.
	cacheEntries.delete(key);
	cacheEntries.set(key, entry);
	return [...entry.sessions];
}

export function beginSessionListLoad(key: string): number {
	activeLoads.set(key, (activeLoads.get(key) ?? 0) + 1);
	return bumpEpoch(key);
}

export function finishSessionListLoad(key: string): void {
	const count = activeLoads.get(key) ?? 0;
	if (count <= 1) activeLoads.delete(key);
	else activeLoads.set(key, count - 1);
	maybePruneEpochMetadata(key);
}

export function invalidateSessionCacheEpoch(key: string, expectedEpoch: number): void {
	if (cacheEpochs.get(key) === expectedEpoch) bumpEpoch(key);
}

export function publishSessionListCache(key: string, expectedEpoch: number, sessions: readonly SessionInfo[]): boolean {
	if (cacheEpochs.get(key) !== expectedEpoch) return false;
	putCacheEntry(key, sessions);
	return true;
}

/** Fence older in-flight readers across all pickers and filter deleted paths from latest shared cache state. */
export function removeDeletedSessionFromSharedCache(affectedKeys: readonly string[], deletedPath: string): void {
	for (const key of new Set(affectedKeys)) {
		bumpEpoch(key);
		const existing = cacheEntries.get(key);
		if (existing) {
			const filtered = existing.sessions.filter((session) => session.path !== deletedPath);
			if (filtered.length !== existing.sessions.length) {
				putCacheEntry(key, filtered);
			}
		}
		maybePruneEpochMetadata(key);
	}
}

export function clearSessionListCacheForTests(): void {
	cacheEntries.clear();
	cacheEpochs.clear();
	activeLoads.clear();
	totalCacheBytes = 0;
}

export function getSessionListCacheMetricsForTests(): {
	keyCount: number;
	totalBytes: number;
	epochCount: number;
} {
	return {
		keyCount: cacheEntries.size,
		totalBytes: totalCacheBytes,
		epochCount: cacheEpochs.size,
	};
}

export { estimateListBytes };

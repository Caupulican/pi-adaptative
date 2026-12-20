/**
 * What an operation does, remembered. The four effect questions read only `operation.*` (the command,
 * its resolved executable and script content, the execution and task directories), never the owner's
 * request, so one reading answers the same operation in any turn and any session. The key carries the
 * System One model id and a digest of the effect questions themselves: a new model or a reworded
 * question never reads an older answer. The owner's request is not cached; `request_authorizes` is
 * asked fresh whenever a cached reading shows an effect.
 */

import { sha256Json } from "../../kernel/utils/sha256.ts";
import {
	OPERATION_EFFECT_IDS,
	OPERATION_EFFECT_PROGRAM,
	type OperationEffectId,
	type OperationEffectReading,
	type OperationJudgmentIdentity,
} from "./operation-classifier.ts";

const EFFECT_QUESTIONS_DIGEST = sha256Json(
	OPERATION_EFFECT_PROGRAM.decisions.filter((decision) =>
		(OPERATION_EFFECT_IDS as readonly string[]).includes(decision.id),
	),
);

export const OPERATION_EFFECT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 1024;

export function operationEffectKey(input: {
	readonly model: string;
	readonly toolName: string;
	readonly operation: string;
	readonly identity: OperationJudgmentIdentity;
}): string {
	return sha256Json([EFFECT_QUESTIONS_DIGEST, input.model, input.toolName, input.operation, input.identity]);
}

/** A short, non-reversible name for an operation identity, for the ledger (the command is never stored). */
export function operationIdentityHash(identity: OperationJudgmentIdentity, operation: string): string {
	return sha256Json([operation, identity]).slice(0, 16);
}

/** The durable side: the decision ledger's `operation_effects` table. */
export interface OperationEffectDurableStore {
	read(cacheKey: string, notBefore: number): Record<string, number | null> | undefined;
	write(cacheKey: string, model: string, readings: Record<string, number | null>, now: number): void;
}

export interface OperationEffectCacheOptions {
	readonly maxEntries?: number;
	readonly ttlMs?: number;
	readonly durable?: () => OperationEffectDurableStore | undefined;
	readonly now?: () => number;
	/** A durable read or write failed; the reading is still served from memory. */
	readonly onDurableFailure?: (error: unknown) => void;
}

function completeReading(raw: Record<string, number | null> | undefined): OperationEffectReading | undefined {
	if (!raw) return undefined;
	const reading: Partial<Record<OperationEffectId, number>> = {};
	for (const id of OPERATION_EFFECT_IDS) {
		const value = raw[id];
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return undefined;
		reading[id] = value;
	}
	return reading as OperationEffectReading;
}

interface CachedEffectEntry {
	readonly reading: OperationEffectReading;
	readonly cachedAt: number;
}

export class OperationEffectCache {
	private readonly memory = new Map<string, CachedEffectEntry>();
	private readonly options: OperationEffectCacheOptions;

	constructor(options: OperationEffectCacheOptions = {}) {
		this.options = options;
	}

	get(key: string): OperationEffectReading | undefined {
		const now = (this.options.now ?? Date.now)();
		const notBefore = now - (this.options.ttlMs ?? OPERATION_EFFECT_TTL_MS);
		const held = this.memory.get(key);
		if (held) {
			if (held.cachedAt < notBefore) {
				this.memory.delete(key);
			} else {
				this.memory.delete(key);
				this.memory.set(key, held);
				return held.reading;
			}
		}
		const store = this.options.durable?.();
		if (!store) return undefined;
		let raw: Record<string, number | null> | undefined;
		try {
			raw = store.read(key, notBefore);
		} catch (error) {
			this.options.onDurableFailure?.(error);
			return undefined;
		}
		const reading = completeReading(raw);
		if (reading) this.remember(key, reading, now);
		return reading;
	}

	/** Keeps a reading only when every effect was answered: a missing answer is never cached as absent. */
	set(key: string, model: string, effects: OperationEffectReading): void {
		const reading = completeReading(effects as Record<string, number | null>);
		if (!reading) return;
		const now = (this.options.now ?? Date.now)();
		this.remember(key, reading, now);
		const store = this.options.durable?.();
		if (!store) return;
		try {
			store.write(key, model, reading as Record<string, number | null>, now);
		} catch (error) {
			this.options.onDurableFailure?.(error);
		}
	}

	private remember(key: string, reading: OperationEffectReading, cachedAt: number): void {
		this.memory.delete(key);
		this.memory.set(key, { reading, cachedAt });
		const max = this.options.maxEntries ?? DEFAULT_MAX_ENTRIES;
		while (this.memory.size > max) {
			const oldest = this.memory.keys().next().value;
			if (oldest === undefined) break;
			this.memory.delete(oldest);
		}
	}
}

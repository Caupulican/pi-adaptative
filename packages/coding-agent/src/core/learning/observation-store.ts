import { existsSync, readFileSync } from "node:fs";
import { isWorkerSession } from "../../kernel/boundary-ports.ts";
import { sha256Hex } from "../../kernel/utils/sha256.ts";
import { stateFile } from "../storage/agent-paths.ts";
import { withFileLockSync, writeFileAtomicSync } from "../util/atomic-file.ts";

/**
 * Durable, BOUNDED evidence-strength store for the learning gate. The gate auto-applies a
 * durable change only once it has been *observed* enough times; a single reflection pass sees a
 * lesson once, so without persistence every proposal would look brand-new and never accumulate the
 * repeated evidence the gate requires. This store counts how many times the SAME lesson (keyed by
 * its durable layer + normalized summary) has been proposed across passes and sessions.
 *
 * File layout mirrors {@link ../models/fitness-store.ts}: a versioned JSON object under
 * `<agentDir>/state/`, best-effort writes, and a corrupt/missing file recovers as a fresh store.
 */

/** Cap per-key counts so a hot lesson can't grow unbounded (the gate only needs a small threshold). */
const MAX_COUNT = 100;
/** Cap the number of tracked keys; least-recently-incremented keys are evicted past this bound. */
const MAX_KEYS = 500;

interface ObservationEntry {
	count: number;
	/** ISO timestamp of the most recent increment; drives least-recently-incremented eviction. */
	lastAt: string;
}

/** One host-validated owner source supporting a preference value: its id and when the owner said it. */
export interface EvidenceReceipt {
	source: string;
	at: string;
}

interface EvidenceReceiptEntry {
	sources: EvidenceReceipt[];
	lastAt: string;
}

interface ObservationStoreFile {
	version: 1;
	/** observationKey -> accumulated evidence for that lesson. */
	observations: Record<string, ObservationEntry>;
	/** value key (scope + preference text) -> validated owner-source receipts, first-seen order. */
	evidence?: Record<string, EvidenceReceiptEntry>;
}

/** Cap validated receipts per preference value and the number of tracked values/facts. */
const MAX_RECEIPTS_PER_VALUE = 8;
const MAX_EVIDENCE_KEYS = 200;
const MAX_RECEIPT_FIELD_CHARS = 96;

function isIsoLike(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 64;
}

/**
 * Stable evidence key for a durable-change proposal: sha256 of the layer plus its summary,
 * lowercased and whitespace-collapsed, truncated to 24 hex chars. Normalization means the same
 * lesson re-observed with reworded whitespace/casing accumulates onto one key instead of scattering.
 */
export function observationKey(layer: string, summary: string): string {
	const normalized = summary.toLowerCase().replace(/\s+/g, " ").trim();
	return sha256Hex(`${layer}\n${normalized}`).slice(0, 24);
}

export class ObservationStore {
	private readonly filePath: string;
	private readonly readOnly: boolean;

	constructor(filePath: string, options?: { readOnly?: boolean }) {
		this.filePath = filePath;
		this.readOnly = options?.readOnly ?? isWorkerSession();
	}

	static forAgentDir(agentDir: string, options?: { readOnly?: boolean }): ObservationStore {
		return new ObservationStore(stateFile(agentDir, "learning-observations.json"), options);
	}

	private load(): ObservationStoreFile {
		try {
			if (!existsSync(this.filePath)) return { version: 1, observations: {} };
			const parsed = JSON.parse(readFileSync(this.filePath, "utf-8")) as ObservationStoreFile;
			if (
				parsed &&
				parsed.version === 1 &&
				parsed.observations &&
				typeof parsed.observations === "object" &&
				!Array.isArray(parsed.observations)
			) {
				// Sanitize per-entry so a partially-mangled file still yields a usable store rather than
				// leaking NaN/undefined counts into the gate.
				const clean: ObservationStoreFile = { version: 1, observations: {} };
				if (parsed.evidence && typeof parsed.evidence === "object" && !Array.isArray(parsed.evidence)) {
					clean.evidence = {};
					for (const [key, value] of Object.entries(parsed.evidence)) {
						const entry = value as Partial<EvidenceReceiptEntry> | undefined;
						if (!entry || !Array.isArray(entry.sources) || !isIsoLike(entry.lastAt)) continue;
						const sources: EvidenceReceipt[] = [];
						for (const receipt of entry.sources) {
							const candidate = receipt as Partial<EvidenceReceipt> | undefined;
							if (
								candidate &&
								typeof candidate.source === "string" &&
								candidate.source.length > 0 &&
								candidate.source.length <= MAX_RECEIPT_FIELD_CHARS &&
								isIsoLike(candidate.at) &&
								!sources.some((seen) => seen.source === candidate.source)
							) {
								sources.push({ source: candidate.source, at: candidate.at });
							}
							if (sources.length >= MAX_RECEIPTS_PER_VALUE) break;
						}
						if (sources.length > 0) clean.evidence[key] = { sources, lastAt: entry.lastAt };
					}
				}
				for (const [key, value] of Object.entries(parsed.observations)) {
					if (
						value &&
						typeof value === "object" &&
						typeof (value as ObservationEntry).count === "number" &&
						Number.isFinite((value as ObservationEntry).count) &&
						typeof (value as ObservationEntry).lastAt === "string"
					) {
						clean.observations[key] = {
							count: Math.min(Math.max(0, Math.floor((value as ObservationEntry).count)), MAX_COUNT),
							lastAt: (value as ObservationEntry).lastAt,
						};
					}
				}
				return clean;
			}
		} catch {
			// Unreadable/corrupt store: start fresh in memory; the next increment rewrites the file.
		}
		return { version: 1, observations: {} };
	}

	private save(file: ObservationStoreFile): void {
		writeFileAtomicSync(this.filePath, `${JSON.stringify(file, null, "\t")}\n`);
	}

	/** Evict least-recently-incremented keys until the store is back within {@link MAX_KEYS}. */
	private evict(file: ObservationStoreFile): void {
		const keys = Object.keys(file.observations);
		if (keys.length <= MAX_KEYS) return;
		keys.sort((a, b) => {
			const la = file.observations[a]!.lastAt;
			const lb = file.observations[b]!.lastAt;
			return la < lb ? -1 : la > lb ? 1 : 0;
		});
		for (const key of keys.slice(0, keys.length - MAX_KEYS)) {
			delete file.observations[key];
		}
	}

	/**
	 * Record one more observation of `key` and return the new (capped) count. Load-mutate-save runs
	 * under a single exclusive lock so two concurrent increments (e.g. two reflection passes across
	 * sessions sharing an agentDir) can't both read the old count and drop one increment.
	 */
	increment(key: string, at?: string): number {
		if (this.readOnly) {
			// Zero-footprint (worker session): no lock, no dir, no write -- just the pure-read
			// equivalent of what a real increment would have returned.
			const file = this.load();
			return Math.min((file.observations[key]?.count ?? 0) + 1, MAX_COUNT);
		}
		const now = at ?? new Date().toISOString();
		return withFileLockSync(this.filePath, () => {
			const file = this.load();
			const count = Math.min((file.observations[key]?.count ?? 0) + 1, MAX_COUNT);
			file.observations[key] = { count, lastAt: now };
			this.evict(file);
			this.save(file);
			return count;
		});
	}

	/** Current observation count for `key` (0 if never observed). */
	get(key: string): number {
		return this.load().observations[key]?.count ?? 0;
	}

	private static evictByLastAt<T extends { lastAt: string }>(table: Record<string, T>, max: number): void {
		const keys = Object.keys(table);
		if (keys.length <= max) return;
		keys.sort((a, b) => (table[a]!.lastAt < table[b]!.lastAt ? -1 : table[a]!.lastAt > table[b]!.lastAt ? 1 : 0));
		for (const key of keys.slice(0, keys.length - max)) delete table[key];
	}

	/** Validated owner-source receipts recorded for a preference value (empty if none). */
	getEvidenceReceipts(valueKey: string): EvidenceReceipt[] {
		return (this.load().evidence?.[valueKey]?.sources ?? []).map((receipt) => ({ ...receipt }));
	}

	/**
	 * Record host-validated receipts for a preference value the moment they are validated (a first
	 * candidate's evidence is kept before the value becomes eligible), deduplicated by source so a
	 * replayed source across restarts or sessions stays one, bounded per value and in the number of
	 * tracked values. When the bound is exceeded the OLDEST receipts are dropped, so the newest
	 * validated evidence is always retained. Returns the receipts that now support the value,
	 * oldest first.
	 */
	recordEvidenceReceipts(valueKey: string, receipts: readonly EvidenceReceipt[], at?: string): EvidenceReceipt[] {
		const merge = (file: ObservationStoreFile): EvidenceReceipt[] => {
			const union = [...(file.evidence?.[valueKey]?.sources ?? [])];
			for (const receipt of receipts) {
				if (receipt.source.length === 0 || receipt.source.length > MAX_RECEIPT_FIELD_CHARS) continue;
				if (!union.some((seen) => seen.source === receipt.source))
					union.push({ source: receipt.source, at: receipt.at });
			}
			union.sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0));
			return union.length > MAX_RECEIPTS_PER_VALUE ? union.slice(union.length - MAX_RECEIPTS_PER_VALUE) : union;
		};
		if (this.readOnly) return merge(this.load());
		const now = at ?? new Date().toISOString();
		return withFileLockSync(this.filePath, () => {
			const file = this.load();
			const union = merge(file);
			if (union.length > 0) {
				file.evidence ??= {};
				file.evidence[valueKey] = { sources: union, lastAt: now };
				ObservationStore.evictByLastAt(file.evidence, MAX_EVIDENCE_KEYS);
				this.save(file);
			}
			return union;
		});
	}
}

import { stateFile } from "../agent-paths.ts";
import {
	type HostFingerprint,
	HostStateStore,
	type HostStateWriteBehindOptions,
	isHostFingerprint,
} from "../models/host-state-store.ts";
import { isWorkerSession } from "../session-role.ts";
import { isRecordObject } from "../util/value-guards.ts";

const STORE_VERSION = 1;
const MAX_STATS_PER_HOST = 500;
const MAX_OBSERVATIONS_PER_HOST = 500;
const MAX_OBSERVATION_BYTES_PER_HOST = 128 * 1024;
const TARGET_OBSERVATION_BYTES_PER_HOST = 96 * 1024;
const MAX_INTENT_AGREEMENT_PER_HOST = 500;
const MAX_EVIDENCE_MAP_BYTES = 128 * 1024;
const TARGET_EVIDENCE_MAP_BYTES = 96 * 1024;
export const MAX_TOOL_PERFORMANCE_HOSTS = 4;
export const TOOL_PERFORMANCE_TOTAL_BYTES_BUDGET = 512 * 1024;
const MAX_RANKED_TOOLS = 6;
const MAX_SHORTLIST_TOOLS = 3;
const EWMA_ALPHA = 0.25;

export type ToolSelectionIntentClass = "read" | "search" | "execute" | "write" | "retrieve" | "explain" | "other";

export interface ToolPerformanceKey {
	modelRef: string;
	intentClass: ToolSelectionIntentClass;
	tool: string;
}

export interface ToolPerformanceStats extends ToolPerformanceKey {
	alpha: number;
	beta: number;
	sampleCount: number;
	latencyEwmaMs?: number;
	latencyDeviationEwmaMs?: number;
	inputTokenEstimateEwma?: number;
	outputTokenEstimateEwma?: number;
	repairCount: number;
	bounceCount: number;
	failureCount: number;
	lastUsedAt: string;
}

export interface ToolSelectionObservation {
	at: string;
	modelRef: string;
	intentClass: ToolSelectionIntentClass;
	actualTool: string;
	firstTool: boolean;
	succeeded: boolean;
	disposition: "recommend" | "shortlist" | "abstain";
	recommendation?: string;
	shortlist: string[];
	entropy: number;
	margin: number;
	/** Redacted ranking: names and numeric scores only, never prompts, arguments, paths, or output. */
	ranked: Array<{ tool: string; utility: number; probability: number }>;
	latencyMs?: number;
	inputTokenEstimate?: number;
	outputTokenEstimate?: number;
}

export interface ToolSelectionMetrics {
	firstToolAttempts: number;
	firstToolSuccesses: number;
	wrongToolOrFailureCount: number;
	recommendationCount: number;
	recommendationMatchedCount: number;
	shortlistCount: number;
	abstentionCount: number;
	averageLatencyMs?: number;
	averageInputTokenEstimate?: number;
	averageOutputTokenEstimate?: number;
}

/**
 * Durable, per-(model,intent) aggregate of the observe-mode loop: does the raw expected-utility
 * ranking's top pick (`ToolSelectionObservation.ranked[0]`) match what the model actually called
 * (`ToolSelectionObservation.actualTool`)? Tracked separately from the capped, rolling
 * `observations` log so evidence for a given (model,intent) pair survives that log's trimming.
 * `hintActive*` fields are the SAME agreement measure, but restricted to calls made while an
 * evidence-gated promotion hint (see promotion.ts) was active for this bucket — the hint's own
 * efficacy trace: it never gates activation directly (that is always
 * recomputed live from `ToolPerformanceStats`), but it is the durable evidence a report can show
 * for "is the hint still earning its keep".
 */
export interface ToolSelectionIntentAgreement {
	modelRef: string;
	intentClass: ToolSelectionIntentClass;
	sampleCount: number;
	agreementCount: number;
	hintActiveSampleCount: number;
	hintActiveAgreementCount: number;
	lastUpdatedAt: string;
}

interface HostToolPerformanceData {
	host: HostFingerprint;
	stats: Record<string, ToolPerformanceStats>;
	statsBytes: number;
	observations: ToolSelectionObservation[];
	observationBytes: number;
	intentAgreement: Record<string, ToolSelectionIntentAgreement>;
	intentAgreementBytes: number;
}

export interface ToolExecutionObservation {
	key: ToolPerformanceKey;
	success: boolean;
	latencyMs: number;
	inputTokenEstimate?: number;
	outputTokenEstimate?: number;
	selection: Omit<ToolSelectionObservation, "at" | "modelRef" | "intentClass" | "actualTool" | "succeeded">;
	at?: string;
	/**
	 * Whether an evidence-gated promotion hint (promotion.ts) was already active for this
	 * (model,intent) bucket BEFORE this call was recorded — captured by the controller at
	 * `begin()` time, so it reflects evidence up to but not including this observation. Used only
	 * to bucket the durable agreement stats (`ToolSelectionIntentAgreement.hintActive*`); never
	 * changes what gets recorded, only how it is split for the efficacy report.
	 */
	hintActiveAtCallTime?: boolean;
}

function statKey(key: ToolPerformanceKey): string {
	return `${key.modelRef}\0${key.intentClass}\0${key.tool}`;
}

function capturePerformanceKey(key: ToolPerformanceKey): ToolPerformanceKey {
	return { modelRef: key.modelRef, intentClass: key.intentClass, tool: key.tool };
}

function intentAgreementKey(modelRef: string, intentClass: ToolSelectionIntentClass): string {
	return `${modelRef}\0${intentClass}`;
}

function isIntentClass(value: unknown): value is ToolSelectionIntentClass {
	return (
		value === "read" ||
		value === "search" ||
		value === "execute" ||
		value === "write" ||
		value === "retrieve" ||
		value === "explain" ||
		value === "other"
	);
}

function isStats(value: unknown): value is ToolPerformanceStats {
	return (
		isRecordObject(value) &&
		typeof value.modelRef === "string" &&
		isIntentClass(value.intentClass) &&
		typeof value.tool === "string" &&
		isCount(value.alpha) &&
		value.alpha > 0 &&
		isCount(value.beta) &&
		value.beta > 0 &&
		isCount(value.sampleCount) &&
		isCount(value.repairCount) &&
		isCount(value.bounceCount) &&
		isCount(value.failureCount) &&
		value.failureCount <= value.sampleCount &&
		value.beta === value.failureCount + 1 &&
		value.alpha === value.sampleCount - value.failureCount + 1 &&
		isOptionalMeasurement(value.latencyEwmaMs) &&
		isOptionalMeasurement(value.latencyDeviationEwmaMs) &&
		isOptionalMeasurement(value.inputTokenEstimateEwma) &&
		isOptionalMeasurement(value.outputTokenEstimateEwma) &&
		isTimestamp(value.lastUsedAt)
	);
}

function isObservation(value: unknown): value is ToolSelectionObservation {
	return (
		isRecordObject(value) &&
		isTimestamp(value.at) &&
		typeof value.modelRef === "string" &&
		isIntentClass(value.intentClass) &&
		typeof value.actualTool === "string" &&
		typeof value.firstTool === "boolean" &&
		typeof value.succeeded === "boolean" &&
		(value.disposition === "recommend" || value.disposition === "shortlist" || value.disposition === "abstain") &&
		Array.isArray(value.shortlist) &&
		value.shortlist.length <= MAX_SHORTLIST_TOOLS &&
		value.shortlist.every((tool) => typeof tool === "string") &&
		finiteNonNegative(value.entropy) !== undefined &&
		typeof value.margin === "number" &&
		Number.isFinite(value.margin) &&
		Array.isArray(value.ranked) &&
		value.ranked.length <= MAX_RANKED_TOOLS &&
		value.ranked.every(
			(entry) =>
				isRecordObject(entry) &&
				typeof entry.tool === "string" &&
				typeof entry.utility === "number" &&
				Number.isFinite(entry.utility) &&
				typeof entry.probability === "number" &&
				Number.isFinite(entry.probability) &&
				entry.probability >= 0 &&
				entry.probability <= 1,
		) &&
		isOptionalMeasurement(value.latencyMs) &&
		isOptionalMeasurement(value.inputTokenEstimate) &&
		isOptionalMeasurement(value.outputTokenEstimate)
	);
}

function isIntentAgreement(value: unknown): value is ToolSelectionIntentAgreement {
	return (
		isRecordObject(value) &&
		typeof value.modelRef === "string" &&
		isIntentClass(value.intentClass) &&
		isCount(value.sampleCount) &&
		isCount(value.agreementCount) &&
		isCount(value.hintActiveSampleCount) &&
		isCount(value.hintActiveAgreementCount) &&
		value.agreementCount <= value.sampleCount &&
		value.hintActiveSampleCount <= value.sampleCount &&
		value.hintActiveAgreementCount <= value.hintActiveSampleCount &&
		value.hintActiveAgreementCount <= value.agreementCount &&
		isTimestamp(value.lastUpdatedAt)
	);
}

function emptyStats(key: ToolPerformanceKey, at: string): ToolPerformanceStats {
	return {
		...capturePerformanceKey(key),
		alpha: 1,
		beta: 1,
		sampleCount: 0,
		repairCount: 0,
		bounceCount: 0,
		failureCount: 0,
		lastUsedAt: at,
	};
}

function emptyIntentAgreement(
	modelRef: string,
	intentClass: ToolSelectionIntentClass,
	at: string,
): ToolSelectionIntentAgreement {
	return {
		modelRef,
		intentClass,
		sampleCount: 0,
		agreementCount: 0,
		hintActiveSampleCount: 0,
		hintActiveAgreementCount: 0,
		lastUpdatedAt: at,
	};
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isTimestamp(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isOptionalMeasurement(value: unknown): boolean {
	return value === undefined || finiteNonNegative(value) !== undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function updateEwma(previous: number | undefined, next: number | undefined): number | undefined {
	if (next === undefined) return previous;
	return previous === undefined ? next : previous + EWMA_ALPHA * (next - previous);
}

function updateDeviation(
	previousValue: number | undefined,
	previousDeviation: number | undefined,
	next: number | undefined,
): number | undefined {
	if (next === undefined) return previousDeviation;
	const deviation = previousValue === undefined ? 0 : Math.abs(next - previousValue);
	return updateEwma(previousDeviation, deviation);
}

function encodedObservationBytes(observation: ToolSelectionObservation): number {
	return Buffer.byteLength(JSON.stringify(observation), "utf8");
}

function trimObservations(observations: ToolSelectionObservation[]): {
	observations: ToolSelectionObservation[];
	bytes: number;
} {
	let bytes = 2;
	for (const observation of observations) {
		bytes += encodedObservationBytes(observation) + (bytes > 2 ? 1 : 0);
	}
	if (observations.length <= MAX_OBSERVATIONS_PER_HOST && bytes <= MAX_OBSERVATION_BYTES_PER_HOST) {
		return { observations, bytes };
	}

	const retained: ToolSelectionObservation[] = [];
	bytes = 2;
	for (let index = observations.length - 1; index >= 0 && retained.length < MAX_OBSERVATIONS_PER_HOST; index -= 1) {
		const observation = observations[index]!;
		const addition = encodedObservationBytes(observation) + (retained.length > 0 ? 1 : 0);
		if (bytes + addition > TARGET_OBSERVATION_BYTES_PER_HOST) break;
		retained.push(observation);
		bytes += addition;
	}
	retained.reverse();
	return { observations: retained, bytes };
}

function parseHost(value: unknown, hostId: string): HostToolPerformanceData | undefined {
	if (
		!isRecordObject(value) ||
		!isHostFingerprint(value.host) ||
		value.host.id !== hostId ||
		!isRecordObject(value.stats) ||
		!Array.isArray(value.observations)
	)
		return undefined;
	const host = value.host;
	const observations = trimObservations(value.observations.filter(isObservation));
	// intentAgreement is a purely additive field (older store files predate it) — tolerate absence
	// rather than bumping STORE_VERSION, same as any other backward-compatible default-empty field.
	const intentAgreementRaw = isRecordObject(value.intentAgreement) ? value.intentAgreement : {};
	const stats = trimEvidenceRecords(
		Object.fromEntries(
			Object.entries(value.stats).filter(
				(entry): entry is [string, ToolPerformanceStats] => isStats(entry[1]) && entry[0] === statKey(entry[1]),
			),
		),
		MAX_STATS_PER_HOST,
		(entry) => entry.lastUsedAt,
	);
	const intentAgreement = trimEvidenceRecords(
		Object.fromEntries(
			Object.entries(intentAgreementRaw).filter(
				(entry): entry is [string, ToolSelectionIntentAgreement] =>
					isIntentAgreement(entry[1]) && entry[0] === intentAgreementKey(entry[1].modelRef, entry[1].intentClass),
			),
		),
		MAX_INTENT_AGREEMENT_PER_HOST,
		(entry) => entry.lastUpdatedAt,
	);
	return {
		host,
		stats: stats.records,
		statsBytes: stats.bytes,
		observations: observations.observations,
		observationBytes: observations.bytes,
		intentAgreement: intentAgreement.records,
		intentAgreementBytes: intentAgreement.bytes,
	};
}

function encodedEvidenceEntryBytes<T>(key: string, value: T): number {
	return Buffer.byteLength(JSON.stringify(key), "utf8") + 1 + Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Same retention policy for both aggregate maps; load always measures bytes instead of trusting disk counters. */
function trimEvidenceRecords<T>(
	records: Record<string, T>,
	maxCount: number,
	timestamp: (record: T) => string,
	knownBytes?: number,
): { records: Record<string, T>; bytes: number } {
	const entries = Object.entries(records);
	const bytes =
		knownBytes ??
		2 +
			Math.max(0, entries.length - 1) +
			entries.reduce((sum, [key, record]) => sum + encodedEvidenceEntryBytes(key, record), 0);
	if (entries.length <= maxCount && bytes <= MAX_EVIDENCE_MAP_BYTES) return { records, bytes };
	entries.sort(([, left], [, right]) => Date.parse(timestamp(right)) - Date.parse(timestamp(left)));
	const retained: Array<[string, T]> = [];
	let retainedBytes = 2;
	for (const entry of entries) {
		if (retained.length === maxCount) break;
		const addition = encodedEvidenceEntryBytes(...entry) + (retained.length > 0 ? 1 : 0);
		if (retainedBytes + addition > TARGET_EVIDENCE_MAP_BYTES) continue;
		retained.push(entry);
		retainedBytes += addition;
	}
	return { records: Object.fromEntries(retained), bytes: retainedBytes };
}

/** Ordinary updates measure only the changed record; rescan/sort only at a retention boundary. */
function putEvidenceRecord<T>(
	records: Record<string, T>,
	bytes: number,
	key: string,
	value: T,
	maxCount: number,
	timestamp: (record: T) => string,
): { records: Record<string, T>; bytes: number } {
	const previous = records[key];
	const removed = previous === undefined ? 0 : encodedEvidenceEntryBytes(key, previous);
	const comma = previous === undefined && bytes > 2 ? 1 : 0;
	records[key] = value;
	return trimEvidenceRecords(
		records,
		maxCount,
		timestamp,
		bytes - removed + encodedEvidenceEntryBytes(key, value) + comma,
	);
}

/** The record backed by more samples, the later one on a tie. */
function foldKeyedByLargerSample<T>(
	maps: ReadonlyArray<Record<string, T>>,
	samples: (record: T) => number,
	timestamp: (record: T) => string,
): Record<string, T> {
	const folded: Record<string, T> = {};
	for (const records of maps) {
		for (const [key, record] of Object.entries(records)) {
			const current = folded[key];
			if (
				!current ||
				samples(record) > samples(current) ||
				(samples(record) === samples(current) && Date.parse(timestamp(record)) > Date.parse(timestamp(current)))
			)
				folded[key] = record;
		}
	}
	return folded;
}

/**
 * Fold the rows stored under earlier host ids of this machine into one row. A stats or agreement record
 * keeps the version backed by more samples (never a sum, so folding the same rows twice cannot
 * double-count); the observation log is the union of distinct observations, newest kept within its bounds.
 */
function foldLegacyToolPerformanceHosts(
	legacy: readonly HostToolPerformanceData[],
	host: HostFingerprint,
): { data: HostToolPerformanceData; rows: number } {
	const stats = trimEvidenceRecords(
		foldKeyedByLargerSample(
			legacy.map((data) => data.stats),
			(record) => record.sampleCount,
			(record) => record.lastUsedAt,
		),
		MAX_STATS_PER_HOST,
		(record) => record.lastUsedAt,
	);
	const intentAgreement = trimEvidenceRecords(
		foldKeyedByLargerSample(
			legacy.map((data) => data.intentAgreement),
			(record) => record.sampleCount,
			(record) => record.lastUpdatedAt,
		),
		MAX_INTENT_AGREEMENT_PER_HOST,
		(record) => record.lastUpdatedAt,
	);
	const distinct = new Map<string, ToolSelectionObservation>();
	for (const data of legacy) {
		for (const observation of data.observations) distinct.set(JSON.stringify(observation), observation);
	}
	const observations = trimObservations([...distinct.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)));
	return {
		data: {
			host,
			stats: stats.records,
			statsBytes: stats.bytes,
			observations: observations.observations,
			observationBytes: observations.bytes,
			intentAgreement: intentAgreement.records,
			intentAgreementBytes: intentAgreement.bytes,
		},
		rows:
			Object.keys(stats.records).length +
			Object.keys(intentAgreement.records).length +
			observations.observations.length,
	};
}

function hostLastActivityMs(data: HostToolPerformanceData): number {
	let latest = 0;
	for (const stat of Object.values(data.stats)) {
		const parsed = Date.parse(stat.lastUsedAt);
		if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
	}
	for (const observation of data.observations) {
		const parsed = Date.parse(observation.at);
		if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
	}
	for (const agreement of Object.values(data.intentAgreement)) {
		const parsed = Date.parse(agreement.lastUpdatedAt);
		if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
	}
	return latest;
}

/** Retains the current host plus the most recent bounded peer hosts within host-count and byte caps. */
export function pruneToolPerformanceHosts(
	hosts: Readonly<Record<string, HostToolPerformanceData>>,
	currentHostId: string,
	maxHosts = MAX_TOOL_PERFORMANCE_HOSTS,
	totalBytesBudget = TOOL_PERFORMANCE_TOTAL_BYTES_BUDGET,
): Record<string, HostToolPerformanceData> {
	const result: Record<string, HostToolPerformanceData> = {};
	const current = hosts[currentHostId];
	let totalBytes = 2;
	if (current) {
		result[currentHostId] = current;
		totalBytes += Buffer.byteLength(JSON.stringify(current), "utf8");
	}
	const others = Object.entries(hosts)
		.filter(([id]) => id !== currentHostId)
		.map(([id, data]) => ({ id, data, lastActivityMs: hostLastActivityMs(data) }))
		.sort((left, right) => right.lastActivityMs - left.lastActivityMs || left.id.localeCompare(right.id));
	for (const entry of others) {
		if (Object.keys(result).length >= maxHosts) break;
		const encodedBytes = Buffer.byteLength(JSON.stringify(entry.data), "utf8");
		if (totalBytes + encodedBytes > totalBytesBudget) continue;
		result[entry.id] = entry.data;
		totalBytes += encodedBytes;
	}
	return result;
}

export class ToolPerformanceStore {
	private readonly storage: HostStateStore<HostToolPerformanceData>;

	constructor(
		filePath: string,
		options: {
			fingerprint?: () => HostFingerprint;
			readOnly?: boolean;
			writeBehind?: HostStateWriteBehindOptions;
		} = {},
	) {
		this.storage = new HostStateStore({
			filePath,
			version: STORE_VERSION,
			fingerprint: options.fingerprint,
			readOnly: options.readOnly ?? isWorkerSession(),
			parseHost,
			foldLegacyHosts: foldLegacyToolPerformanceHosts,
			pruneHosts: pruneToolPerformanceHosts,
			writeBehind: options.writeBehind,
		});
	}

	static forAgentDir(
		agentDir: string,
		options: {
			fingerprint?: () => HostFingerprint;
			readOnly?: boolean;
			writeBehind?: HostStateWriteBehindOptions;
		} = {},
	): ToolPerformanceStore {
		return new ToolPerformanceStore(stateFile(agentDir, "tool-performance.json"), options);
	}

	/** Persist every pending write-behind observation now; see HostStateStore.flush. */
	flush(): void {
		this.storage.flush();
	}

	/** Flush and stop batching; the session owning this store calls it on dispose. */
	close(): void {
		this.storage.close();
	}

	private createHostData(host: HostFingerprint): HostToolPerformanceData {
		return {
			host,
			stats: {},
			statsBytes: 2,
			observations: [],
			observationBytes: 2,
			intentAgreement: {},
			intentAgreementBytes: 2,
		};
	}

	private putStats(host: HostToolPerformanceData, key: string, value: ToolPerformanceStats): void {
		const bounded = putEvidenceRecord(
			host.stats,
			host.statsBytes,
			key,
			value,
			MAX_STATS_PER_HOST,
			(entry) => entry.lastUsedAt,
		);
		host.stats = bounded.records;
		host.statsBytes = bounded.bytes;
	}

	get(key: ToolPerformanceKey): ToolPerformanceStats {
		const host = this.storage.getHost();
		const stats = host?.stats[statKey(key)];
		return stats ? structuredClone(stats) : emptyStats(key, new Date(0).toISOString());
	}

	/** One fresh durable snapshot of every per-tool track record for a model. */
	getStatsForModel(modelRef: string): ToolPerformanceStats[] {
		const host = this.storage.getHost();
		if (!host) return [];
		return structuredClone(Object.values(host.stats).filter((stats) => stats.modelRef === modelRef));
	}

	/** Every per-tool track record recorded for a (model,intent) bucket — the promotion.ts input. */
	getStatsForIntent(modelRef: string, intentClass: ToolSelectionIntentClass): ToolPerformanceStats[] {
		const host = this.storage.getHost();
		if (!host) return [];
		return structuredClone(
			Object.values(host.stats).filter((stats) => stats.modelRef === modelRef && stats.intentClass === intentClass),
		);
	}

	/** Durable observe-mode agreement for one (model,intent) bucket (see {@link ToolSelectionIntentAgreement}). */
	getIntentAgreement(modelRef: string, intentClass: ToolSelectionIntentClass): ToolSelectionIntentAgreement {
		const host = this.storage.getHost();
		const record = host?.intentAgreement[intentAgreementKey(modelRef, intentClass)];
		return record ? structuredClone(record) : emptyIntentAgreement(modelRef, intentClass, new Date(0).toISOString());
	}

	/** All recorded (model,intent) agreement buckets, optionally scoped to one model — report input. */
	getAllIntentAgreements(modelRef?: string): ToolSelectionIntentAgreement[] {
		const host = this.storage.getHost();
		return structuredClone(
			Object.values(host?.intentAgreement ?? {}).filter(
				(record) => modelRef === undefined || record.modelRef === modelRef,
			),
		);
	}

	recordValidation(
		inputKey: ToolPerformanceKey,
		outcome: "repaired" | "bounced",
		at = new Date().toISOString(),
	): ToolPerformanceStats {
		const key = capturePerformanceKey(inputKey);
		return this.storage.mutateCurrentHost(
			(host) => this.createHostData(host),
			(host) => {
				const storageKey = statKey(key);
				const current = host.stats[storageKey] ?? emptyStats(key, at);
				const next: ToolPerformanceStats = {
					...current,
					repairCount: current.repairCount + (outcome === "repaired" ? 1 : 0),
					bounceCount: current.bounceCount + (outcome === "bounced" ? 1 : 0),
					lastUsedAt: at,
				};
				this.putStats(host, storageKey, next);
				return { result: structuredClone(next), changed: true };
			},
		);
	}

	recordExecution(input: ToolExecutionObservation): ToolPerformanceStats {
		// The replay callback owns this bounded snapshot. Caller mutation, reuse or later
		// freezing of persisted state must never change the evidence already admitted.
		const observation: ToolExecutionObservation = {
			key: capturePerformanceKey(input.key),
			success: input.success,
			latencyMs: input.latencyMs,
			inputTokenEstimate: input.inputTokenEstimate,
			outputTokenEstimate: input.outputTokenEstimate,
			hintActiveAtCallTime: input.hintActiveAtCallTime,
			at: input.at,
			selection: {
				firstTool: input.selection.firstTool,
				disposition: input.selection.disposition,
				recommendation: input.selection.recommendation,
				shortlist: input.selection.shortlist.slice(0, MAX_SHORTLIST_TOOLS),
				entropy: input.selection.entropy,
				margin: input.selection.margin,
				ranked: input.selection.ranked
					.slice(0, MAX_RANKED_TOOLS)
					.map(({ tool, utility, probability }) => ({ tool, utility, probability })),
			},
		};
		const at = observation.at ?? new Date().toISOString();
		return this.storage.mutateCurrentHost(
			(host) => this.createHostData(host),
			(host) => {
				const storageKey = statKey(observation.key);
				const current = host.stats[storageKey] ?? emptyStats(observation.key, at);
				const latencyMs = finiteNonNegative(observation.latencyMs);
				const inputTokenEstimate = finiteNonNegative(observation.inputTokenEstimate);
				const outputTokenEstimate = finiteNonNegative(observation.outputTokenEstimate);
				const next: ToolPerformanceStats = {
					...current,
					alpha: current.alpha + (observation.success ? 1 : 0),
					beta: current.beta + (observation.success ? 0 : 1),
					sampleCount: current.sampleCount + 1,
					latencyEwmaMs: updateEwma(current.latencyEwmaMs, latencyMs),
					latencyDeviationEwmaMs: updateDeviation(
						current.latencyEwmaMs,
						current.latencyDeviationEwmaMs,
						latencyMs,
					),
					inputTokenEstimateEwma: updateEwma(current.inputTokenEstimateEwma, inputTokenEstimate),
					outputTokenEstimateEwma: updateEwma(current.outputTokenEstimateEwma, outputTokenEstimate),
					failureCount: current.failureCount + (observation.success ? 0 : 1),
					lastUsedAt: at,
				};
				this.putStats(host, storageKey, next);
				const selectionObservation: ToolSelectionObservation = {
					...observation.selection,
					at,
					modelRef: observation.key.modelRef,
					intentClass: observation.key.intentClass,
					actualTool: observation.key.tool,
					succeeded: observation.success,
					latencyMs,
					inputTokenEstimate,
					outputTokenEstimate,
				};
				host.observations.push(selectionObservation);
				host.observationBytes +=
					encodedObservationBytes(selectionObservation) + (host.observations.length > 1 ? 1 : 0);
				if (
					host.observations.length > MAX_OBSERVATIONS_PER_HOST ||
					host.observationBytes > MAX_OBSERVATION_BYTES_PER_HOST
				) {
					const trimmed = trimObservations(host.observations);
					host.observations = trimmed.observations;
					host.observationBytes = trimmed.bytes;
				}

				// Observe-mode agreement: did the RAW ranking's top pick (before any actual-tool-only
				// eligibility gating) match what the model actually called? Recorded durably per
				// (model,intent), separate from the capped `observations` log above, so it survives trimming.
				const predictedBest = observation.selection.ranked[0]?.tool;
				const agreed = predictedBest !== undefined && predictedBest === observation.key.tool;
				const agreementKey = intentAgreementKey(observation.key.modelRef, observation.key.intentClass);
				const currentAgreement =
					host.intentAgreement[agreementKey] ??
					emptyIntentAgreement(observation.key.modelRef, observation.key.intentClass, at);
				const nextAgreement: ToolSelectionIntentAgreement = {
					...currentAgreement,
					sampleCount: currentAgreement.sampleCount + 1,
					agreementCount: currentAgreement.agreementCount + (agreed ? 1 : 0),
					hintActiveSampleCount:
						currentAgreement.hintActiveSampleCount + (observation.hintActiveAtCallTime ? 1 : 0),
					hintActiveAgreementCount:
						currentAgreement.hintActiveAgreementCount + (observation.hintActiveAtCallTime && agreed ? 1 : 0),
					lastUpdatedAt: at,
				};
				const boundedAgreement = putEvidenceRecord(
					host.intentAgreement,
					host.intentAgreementBytes,
					agreementKey,
					nextAgreement,
					MAX_INTENT_AGREEMENT_PER_HOST,
					(entry) => entry.lastUpdatedAt,
				);
				host.intentAgreement = boundedAgreement.records;
				host.intentAgreementBytes = boundedAgreement.bytes;

				return { result: structuredClone(next), changed: true };
			},
		);
	}

	getMetrics(modelRef?: string): ToolSelectionMetrics {
		const host = this.storage.getHost();
		const observations = (host?.observations ?? []).filter(
			(observation) => modelRef === undefined || observation.modelRef === modelRef,
		);
		const firstTools = observations.filter((observation) => observation.firstTool);
		const recommended = observations.filter((observation) => observation.disposition === "recommend");
		const average = (values: Array<number | undefined>): number | undefined => {
			const present = values.filter((value): value is number => value !== undefined);
			return present.length > 0 ? present.reduce((sum, value) => sum + value, 0) / present.length : undefined;
		};
		return {
			firstToolAttempts: firstTools.length,
			firstToolSuccesses: firstTools.filter((observation) => observation.succeeded).length,
			wrongToolOrFailureCount: observations.filter(
				(observation) =>
					!observation.succeeded ||
					(observation.disposition === "recommend" && observation.recommendation !== observation.actualTool),
			).length,
			recommendationCount: recommended.length,
			recommendationMatchedCount: recommended.filter(
				(observation) => observation.recommendation === observation.actualTool,
			).length,
			shortlistCount: observations.filter((observation) => observation.disposition === "shortlist").length,
			abstentionCount: observations.filter((observation) => observation.disposition === "abstain").length,
			averageLatencyMs: average(observations.map((observation) => observation.latencyMs)),
			averageInputTokenEstimate: average(observations.map((observation) => observation.inputTokenEstimate)),
			averageOutputTokenEstimate: average(observations.map((observation) => observation.outputTokenEstimate)),
		};
	}

	getObservations(modelRef?: string): ToolSelectionObservation[] {
		const host = this.storage.getHost();
		return structuredClone(
			(host?.observations ?? []).filter(
				(observation) => modelRef === undefined || observation.modelRef === modelRef,
			),
		);
	}
}

import { isWorkerSession } from "../../kernel/boundary-ports.ts";
import {
	encodeHostState,
	foldKeyedByLargerSample,
	type HostFingerprint,
	HostStateStore,
	type HostStateWriteBehindOptions,
	isHostFingerprint,
} from "../models/host-state-store.ts";
import { stateFile } from "../storage/agent-paths.ts";
import {
	isNonNegativeFinite,
	isNonNegativeSafeInteger,
	isPositiveSafeInteger,
	isRecordObject,
} from "../util/value-guards.ts";
import {
	INTENT_CLASSES,
	MAX_RANKED_TOOLS,
	MAX_SHORTLIST_TOOLS,
	type ToolPerformanceKey,
	type ToolPerformanceStats,
	type ToolSelectionDisposition,
	type ToolSelectionIntentClass,
} from "./expected-utility.ts";

const STORE_VERSION = 1;
const MAX_EVIDENCE_RECORDS = 500;
const MAX_OBSERVATIONS_PER_HOST = 500;
const MAX_OBSERVATION_BYTES_PER_HOST = 128 * 1024;
const TARGET_OBSERVATION_BYTES_PER_HOST = 96 * 1024;
const MAX_EVIDENCE_MAP_BYTES = 128 * 1024;
const TARGET_EVIDENCE_MAP_BYTES = 96 * 1024;
export const MAX_TOOL_PERFORMANCE_HOSTS = 4;
export const TOOL_PERFORMANCE_TOTAL_BYTES_BUDGET = 512 * 1024;
const EWMA_ALPHA = 0.25;

export interface ToolSelectionObservation {
	at: string;
	modelRef: string;
	intentClass: ToolSelectionIntentClass;
	actualTool: string;
	firstTool: boolean;
	succeeded: boolean;
	disposition: ToolSelectionDisposition;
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

function isIntentRecord(
	value: unknown,
): value is Record<string, unknown> & Pick<ToolPerformanceKey, "modelRef" | "intentClass"> {
	return (
		isRecordObject(value) &&
		typeof value.modelRef === "string" &&
		INTENT_CLASSES.some((intent) => intent === value.intentClass)
	);
}

function isStats(value: unknown): value is ToolPerformanceStats {
	return (
		isIntentRecord(value) &&
		typeof value.tool === "string" &&
		isPositiveSafeInteger(value.alpha) &&
		isPositiveSafeInteger(value.beta) &&
		isNonNegativeSafeInteger(value.sampleCount) &&
		isNonNegativeSafeInteger(value.repairCount) &&
		isNonNegativeSafeInteger(value.bounceCount) &&
		isNonNegativeSafeInteger(value.failureCount) &&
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
		isIntentRecord(value) &&
		isTimestamp(value.at) &&
		typeof value.actualTool === "string" &&
		typeof value.firstTool === "boolean" &&
		typeof value.succeeded === "boolean" &&
		(value.disposition === "recommend" || value.disposition === "shortlist" || value.disposition === "abstain") &&
		(value.recommendation === undefined || typeof value.recommendation === "string") &&
		Array.isArray(value.shortlist) &&
		value.shortlist.length <= MAX_SHORTLIST_TOOLS &&
		value.shortlist.every((tool) => typeof tool === "string") &&
		isNonNegativeFinite(value.entropy) &&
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
		isIntentRecord(value) &&
		isNonNegativeSafeInteger(value.sampleCount) &&
		isNonNegativeSafeInteger(value.agreementCount) &&
		isNonNegativeSafeInteger(value.hintActiveSampleCount) &&
		isNonNegativeSafeInteger(value.hintActiveAgreementCount) &&
		value.agreementCount <= value.sampleCount &&
		value.hintActiveSampleCount <= value.sampleCount &&
		value.hintActiveAgreementCount <= value.hintActiveSampleCount &&
		value.hintActiveAgreementCount <= value.agreementCount &&
		isTimestamp(value.lastUpdatedAt)
	);
}

function emptyStats(key: ToolPerformanceKey, at: string): ToolPerformanceStats {
	return {
		...key,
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

function isTimestamp(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isOptionalMeasurement(value: unknown): boolean {
	return value === undefined || isNonNegativeFinite(value);
}

function finiteNonNegative(value: unknown): number | undefined {
	return isNonNegativeFinite(value) ? value : undefined;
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
	// Files predating intent agreement still contain useful samples.
	const agreements = isRecordObject(value.intentAgreement) ? value.intentAgreement : {};
	return hostData(
		value.host,
		Object.fromEntries(
			Object.entries(value.stats).filter(
				(entry): entry is [string, ToolPerformanceStats] => isStats(entry[1]) && entry[0] === statKey(entry[1]),
			),
		),
		value.observations.filter(isObservation),
		Object.fromEntries(
			Object.entries(agreements).filter(
				(entry): entry is [string, ToolSelectionIntentAgreement] =>
					isIntentAgreement(entry[1]) && entry[0] === intentAgreementKey(entry[1].modelRef, entry[1].intentClass),
			),
		),
	);
}

const statTime = (record: ToolPerformanceStats) => record.lastUsedAt;
const agreementTime = (record: ToolSelectionIntentAgreement) => record.lastUpdatedAt;

function hostData(
	host: HostFingerprint,
	samples: HostToolPerformanceData["stats"] = {},
	log: ToolSelectionObservation[] = [],
	agreements: HostToolPerformanceData["intentAgreement"] = {},
): HostToolPerformanceData {
	const stats = trimEvidenceRecords(samples, statTime);
	const observations = trimObservations(log);
	const intentAgreement = trimEvidenceRecords(agreements, agreementTime);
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
	timestamp: (record: T) => string,
	knownBytes?: number,
): { records: Record<string, T>; bytes: number } {
	const entries = Object.entries(records);
	const bytes =
		knownBytes ??
		2 +
			Math.max(0, entries.length - 1) +
			entries.reduce((sum, [key, record]) => sum + encodedEvidenceEntryBytes(key, record), 0);
	if (entries.length <= MAX_EVIDENCE_RECORDS && bytes <= MAX_EVIDENCE_MAP_BYTES) return { records, bytes };
	entries.sort(([, left], [, right]) => Date.parse(timestamp(right)) - Date.parse(timestamp(left)));
	const retained: Array<[string, T]> = [];
	let retainedBytes = 2;
	for (const entry of entries) {
		if (retained.length === MAX_EVIDENCE_RECORDS) break;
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
	timestamp: (record: T) => string,
): { records: Record<string, T>; bytes: number } {
	const previous = records[key];
	const removed = previous === undefined ? 0 : encodedEvidenceEntryBytes(key, previous);
	const comma = previous === undefined && bytes > 2 ? 1 : 0;
	records[key] = value;
	return trimEvidenceRecords(records, timestamp, bytes - removed + encodedEvidenceEntryBytes(key, value) + comma);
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
	const distinct = new Map<string, ToolSelectionObservation>();
	for (const data of legacy) {
		for (const observation of data.observations) distinct.set(JSON.stringify(observation), observation);
	}
	const data = hostData(
		host,
		foldKeyedByLargerSample(
			legacy.map((row) => row.stats),
			(record) => record.sampleCount,
			statTime,
		),
		[...distinct.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
		foldKeyedByLargerSample(
			legacy.map((row) => row.intentAgreement),
			(record) => record.sampleCount,
			agreementTime,
		),
	);
	return {
		data,
		rows: Object.keys(data.stats).length + Object.keys(data.intentAgreement).length + data.observations.length,
	};
}

function hostLastActivityMs(data: HostToolPerformanceData): number {
	let latest = 0;
	const include = (at: string) => {
		const parsed = Date.parse(at);
		if (parsed > latest) latest = parsed;
	};
	for (const stat of Object.values(data.stats)) include(stat.lastUsedAt);
	for (const observation of data.observations) include(observation.at);
	for (const agreement of Object.values(data.intentAgreement)) include(agreement.lastUpdatedAt);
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
	const emptyBytes = Buffer.byteLength(encodeHostState({ version: STORE_VERSION, hosts: {} }));
	let totalBytes = emptyBytes;
	if (current) {
		result[currentHostId] = current;
		totalBytes += encodedEvidenceEntryBytes(currentHostId, current);
	}
	const others = Object.entries(hosts)
		.filter(([id]) => id !== currentHostId)
		.map(([id, data]) => ({ id, data, lastActivityMs: hostLastActivityMs(data) }))
		.sort((left, right) => right.lastActivityMs - left.lastActivityMs || left.id.localeCompare(right.id));
	for (const entry of others) {
		if (Object.keys(result).length >= maxHosts) break;
		const encodedBytes = encodedEvidenceEntryBytes(entry.id, entry.data) + (totalBytes > emptyBytes ? 1 : 0);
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

	private putStats(host: HostToolPerformanceData, key: string, value: ToolPerformanceStats): void {
		const bounded = putEvidenceRecord(host.stats, host.statsBytes, key, value, statTime);
		host.stats = bounded.records;
		host.statsBytes = bounded.bytes;
	}

	getStatsForModel(modelRef: string, intentClass?: ToolSelectionIntentClass): ToolPerformanceStats[] {
		const host = this.storage.getHost();
		if (!host) return [];
		return structuredClone(
			Object.values(host.stats).filter(
				(stats) => stats.modelRef === modelRef && (intentClass === undefined || stats.intentClass === intentClass),
			),
		);
	}

	getAllIntentAgreements(modelRef: string): ToolSelectionIntentAgreement[] {
		const host = this.storage.getHost();
		if (!host) return [];
		return structuredClone(Object.values(host.intentAgreement).filter((record) => record.modelRef === modelRef));
	}

	recordValidation(
		inputKey: ToolPerformanceKey,
		outcome: "repaired" | "bounced",
		at = new Date().toISOString(),
	): void {
		const key = capturePerformanceKey(inputKey);
		const storageKey = statKey(key);
		this.storage.mutateCurrentHost(hostData, (host) => {
			const current = host.stats[storageKey] ?? emptyStats(key, at);
			const next: ToolPerformanceStats = {
				...current,
				repairCount: current.repairCount + (outcome === "repaired" ? 1 : 0),
				bounceCount: current.bounceCount + (outcome === "bounced" ? 1 : 0),
				lastUsedAt: at,
			};
			this.putStats(host, storageKey, next);
			return { result: undefined, changed: true };
		});
	}

	recordExecution(input: ToolExecutionObservation): void {
		// The replay callback owns this bounded snapshot. Caller mutation, reuse or later
		// freezing of persisted state must never change the evidence already admitted.
		const key = capturePerformanceKey(input.key);
		const { success, hintActiveAtCallTime, selection, at = new Date().toISOString() } = input;
		const latencyMs = finiteNonNegative(input.latencyMs);
		const inputTokenEstimate = finiteNonNegative(input.inputTokenEstimate);
		const outputTokenEstimate = finiteNonNegative(input.outputTokenEstimate);
		const observation: ToolSelectionObservation = {
			at,
			modelRef: key.modelRef,
			intentClass: key.intentClass,
			actualTool: key.tool,
			succeeded: success,
			latencyMs,
			inputTokenEstimate,
			outputTokenEstimate,
			firstTool: selection.firstTool,
			disposition: selection.disposition,
			recommendation: selection.recommendation,
			shortlist: selection.shortlist.slice(0, MAX_SHORTLIST_TOOLS),
			entropy: selection.entropy,
			margin: selection.margin,
			ranked: selection.ranked
				.slice(0, MAX_RANKED_TOOLS)
				.map(({ tool, utility, probability }) => ({ tool, utility, probability })),
		};
		const storageKey = statKey(key);
		const agreementKey = intentAgreementKey(key.modelRef, key.intentClass);
		const agreed = observation.ranked[0]?.tool === key.tool;
		this.storage.mutateCurrentHost(hostData, (host) => {
			const current = host.stats[storageKey] ?? emptyStats(key, at);
			const next: ToolPerformanceStats = {
				...current,
				alpha: current.alpha + (success ? 1 : 0),
				beta: current.beta + (success ? 0 : 1),
				sampleCount: current.sampleCount + 1,
				latencyEwmaMs: updateEwma(current.latencyEwmaMs, latencyMs),
				latencyDeviationEwmaMs: updateDeviation(current.latencyEwmaMs, current.latencyDeviationEwmaMs, latencyMs),
				inputTokenEstimateEwma: updateEwma(current.inputTokenEstimateEwma, inputTokenEstimate),
				outputTokenEstimateEwma: updateEwma(current.outputTokenEstimateEwma, outputTokenEstimate),
				failureCount: current.failureCount + (success ? 0 : 1),
				lastUsedAt: at,
			};
			this.putStats(host, storageKey, next);
			host.observations.push(observation);
			host.observationBytes += encodedObservationBytes(observation) + (host.observations.length > 1 ? 1 : 0);
			if (
				host.observations.length > MAX_OBSERVATIONS_PER_HOST ||
				host.observationBytes > MAX_OBSERVATION_BYTES_PER_HOST
			) {
				const trimmed = trimObservations(host.observations);
				host.observations = trimmed.observations;
				host.observationBytes = trimmed.bytes;
			}

			const currentAgreement =
				host.intentAgreement[agreementKey] ?? emptyIntentAgreement(key.modelRef, key.intentClass, at);
			const nextAgreement: ToolSelectionIntentAgreement = {
				...currentAgreement,
				sampleCount: currentAgreement.sampleCount + 1,
				agreementCount: currentAgreement.agreementCount + (agreed ? 1 : 0),
				hintActiveSampleCount: currentAgreement.hintActiveSampleCount + (hintActiveAtCallTime ? 1 : 0),
				hintActiveAgreementCount:
					currentAgreement.hintActiveAgreementCount + (hintActiveAtCallTime && agreed ? 1 : 0),
				lastUpdatedAt: at,
			};
			const boundedAgreement = putEvidenceRecord(
				host.intentAgreement,
				host.intentAgreementBytes,
				agreementKey,
				nextAgreement,
				agreementTime,
			);
			host.intentAgreement = boundedAgreement.records;
			host.intentAgreementBytes = boundedAgreement.bytes;

			return { result: undefined, changed: true };
		});
	}
}

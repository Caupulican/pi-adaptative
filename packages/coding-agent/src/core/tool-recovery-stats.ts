import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ToolArgumentExecutionOutcome, ToolArgumentTeachState } from "@caupulican/pi-ai";
import type { SessionEntry } from "../kernel/session/session-entries.ts";
import { readOptionalBoundedTextFileSync } from "../kernel/storage/bounded-file.ts";
import { sha256Hex } from "../kernel/utils/sha256.ts";
import { isNonNegativeFinite, isNonNegativeSafeInteger, isRecordObject } from "../kernel/utils/value-guards.ts";
import {
	isToolArgumentValidationLogRecord,
	isToolArgumentValidationRecord,
	TOOL_ARGUMENT_VALIDATION_LOG_KIND,
	type ToolArgumentValidationLogRecord,
	type ToolArgumentValidationRecord,
} from "./tool-recovery-records.ts";
import { writeFileAtomicSync } from "./util/atomic-file.ts";

export const TOOL_RECOVERY_EVENT_LIMITS = {
	maxBytes: 4 * 1024 * 1024,
	targetBytes: Math.floor(4 * 1024 * 1024 * 0.75),
	maxRecords: 5_000,
};

const MAX_DETAIL_KEYS = 1_000;
const MAX_STATS_FILES = 1_000;
const MAX_STATS_FILE_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const OTHER_DETAIL_KEY = "__other__";

export interface ToolArgumentValidationTeachEfficacy {
	recurrenceBefore: number;
	recurrenceAfter: number;
	repairedThenSucceeded: number;
	repairedThenFailed: number;
	repairedThenNotRun: number;
}

export interface ToolArgumentValidationStats {
	clean: number;
	repaired: number;
	bounced: number;
	failureModes: Record<string, number>;
	repairsApplied: Record<string, number>;
	taught: Record<ToolArgumentTeachState, number>;
	executionOutcome: Record<ToolArgumentExecutionOutcome, number>;
	teachEfficacy: Record<string, ToolArgumentValidationTeachEfficacy>;
}

interface PersistedToolRecoveryStats {
	version: 1;
	sessionId: string;
	lastRecordSequence: number;
	stats: ToolArgumentValidationStats;
}

export function createEmptyToolArgumentValidationStats(): ToolArgumentValidationStats {
	return {
		clean: 0,
		repaired: 0,
		bounced: 0,
		failureModes: {},
		repairsApplied: {},
		taught: { none: 0, note: 0, rule: 0 },
		executionOutcome: { not_run: 0, succeeded: 0, failed: 0 },
		teachEfficacy: {},
	};
}

function boundedDetailKey(record: Record<string, unknown>, key: string): string {
	if (Object.hasOwn(record, key)) return key;
	if (!(key in record) && Object.keys(record).length < MAX_DETAIL_KEYS - 1) return key;
	return OTHER_DETAIL_KEY;
}

function getTeachEfficacy(stats: ToolArgumentValidationStats, key: string): ToolArgumentValidationTeachEfficacy {
	const existing = stats.teachEfficacy[key];
	if (existing) return existing;
	const created: ToolArgumentValidationTeachEfficacy = {
		recurrenceBefore: 0,
		recurrenceAfter: 0,
		repairedThenSucceeded: 0,
		repairedThenFailed: 0,
		repairedThenNotRun: 0,
	};
	stats.teachEfficacy[key] = created;
	return created;
}

export function consumeToolArgumentValidationRecord(
	stats: ToolArgumentValidationStats,
	record: ToolArgumentValidationRecord,
): void {
	stats[record.outcome] += 1;
	const taught = record.taught ?? "none";
	const executionOutcome = record.executionOutcome ?? "not_run";
	stats.taught[taught] += 1;
	stats.executionOutcome[executionOutcome] += 1;
	const modes = new Set([...record.failureModes, ...record.repairsApplied]);
	for (const mode of record.failureModes) {
		const key = boundedDetailKey(stats.failureModes, mode);
		stats.failureModes[key] = (stats.failureModes[key] ?? 0) + 1;
	}
	for (const repair of record.repairsApplied) {
		const key = boundedDetailKey(stats.repairsApplied, repair);
		stats.repairsApplied[key] = (stats.repairsApplied[key] ?? 0) + 1;
	}
	for (const mode of modes) {
		const key = boundedDetailKey(
			stats.teachEfficacy,
			`${record.provider ?? "unknown"}/${record.model ?? "unknown"}:${mode}`,
		);
		const efficacy = getTeachEfficacy(stats, key);
		if (taught === "none") efficacy.recurrenceBefore++;
		else efficacy.recurrenceAfter++;
	}
	if (record.outcome === "repaired") {
		for (const repair of record.repairsApplied) {
			const key = boundedDetailKey(
				stats.teachEfficacy,
				`${record.provider ?? "unknown"}/${record.model ?? "unknown"}:${repair}`,
			);
			const efficacy = getTeachEfficacy(stats, key);
			if (executionOutcome === "succeeded") efficacy.repairedThenSucceeded++;
			if (executionOutcome === "failed") efficacy.repairedThenFailed++;
			if (executionOutcome === "not_run") efficacy.repairedThenNotRun++;
		}
	}
}

export function isRecordSequence(value: unknown): value is number {
	return isNonNegativeSafeInteger(value) && value < Number.MAX_SAFE_INTEGER;
}

function getToolRecoveryRecordSequence(
	record: Pick<ToolArgumentValidationLogRecord, "recordId" | "sessionId">,
): number {
	const prefix = `${record.sessionId}:`;
	if (!record.recordId.startsWith(prefix)) return -1;
	const raw = record.recordId.slice(prefix.length);
	if (!/^(0|[1-9]\d*)$/.test(raw)) return -1;
	const sequence = Number(raw);
	return isRecordSequence(sequence) ? sequence : -1;
}

function statsPath(eventLogPath: string, sessionId: string): string {
	const id = sha256Hex(sessionId).slice(0, 24);
	return join(dirname(eventLogPath), "tool-recovery-stats", `${id}.json`);
}

function isCountRecord(value: unknown): value is Record<string, number> {
	return isRecordObject(value) && Object.values(value).every(isNonNegativeFinite);
}

function isStatsShape(value: unknown): value is ToolArgumentValidationStats {
	if (!value || typeof value !== "object") return false;
	const stats = value as Partial<ToolArgumentValidationStats>;
	if (!isNonNegativeFinite(stats.clean) || !isNonNegativeFinite(stats.repaired) || !isNonNegativeFinite(stats.bounced))
		return false;
	if (!isCountRecord(stats.failureModes) || !isCountRecord(stats.repairsApplied)) return false;
	if (!isCountRecord(stats.taught) || !isCountRecord(stats.executionOutcome)) return false;
	if (!stats.teachEfficacy || typeof stats.teachEfficacy !== "object") return false;
	return Object.values(stats.teachEfficacy).every(
		(value) =>
			!!value &&
			isNonNegativeFinite(value.recurrenceBefore) &&
			isNonNegativeFinite(value.recurrenceAfter) &&
			isNonNegativeFinite(value.repairedThenSucceeded) &&
			isNonNegativeFinite(value.repairedThenFailed) &&
			isNonNegativeFinite(value.repairedThenNotRun),
	);
}

function isPersistedStats(value: unknown, sessionId: string): value is PersistedToolRecoveryStats {
	if (!value || typeof value !== "object") return false;
	const record = value as Partial<PersistedToolRecoveryStats>;
	return (
		record.version === 1 &&
		record.sessionId === sessionId &&
		isRecordSequence(record.lastRecordSequence) &&
		isStatsShape(record.stats)
	);
}

function readPersistedToolRecoveryStats(
	eventLogPath: string,
	sessionId: string,
): PersistedToolRecoveryStats | undefined {
	const path = statsPath(eventLogPath, sessionId);
	if (!existsSync(path)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
		return isPersistedStats(parsed, sessionId) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function pruneStatsFiles(directory: string, currentPath: string): void {
	const now = Date.now();
	const files = readdirSync(directory)
		.filter((name) => name.endsWith(".json"))
		.map((name) => {
			const path = join(directory, name);
			return { path, mtimeMs: statSync(path).mtimeMs };
		})
		.sort((left, right) => left.mtimeMs - right.mtimeMs);
	let retained = files.length;
	for (const file of files) {
		if (file.path === currentPath) continue;
		if (retained <= MAX_STATS_FILES && now - file.mtimeMs <= MAX_STATS_FILE_AGE_MS) continue;
		try {
			unlinkSync(file.path);
			retained--;
		} catch {}
	}
}

function writePersistedToolRecoveryStats(eventLogPath: string, summary: PersistedToolRecoveryStats): void {
	const path = statsPath(eventLogPath, summary.sessionId);
	const isNewSummary = !existsSync(path);
	writeFileAtomicSync(path, JSON.stringify(summary));
	if (isNewSummary) pruneStatsFiles(dirname(path), path);
}

/** The worker persists only sidecar counts. Session views also include historical custom entries. */
export function recoverToolValidationStats(
	eventLogPath: string,
	sessionId: string,
	entries: readonly SessionEntry[] = [],
	nextSequence?: number,
): PersistedToolRecoveryStats {
	const persisted = readPersistedToolRecoveryStats(eventLogPath, sessionId);
	// A gap can contain events that reached the log before an interrupted summary write.
	if (persisted && nextSequence !== undefined && nextSequence <= persisted.lastRecordSequence + 1) return persisted;
	const summary: PersistedToolRecoveryStats = persisted ?? {
		version: 1,
		sessionId,
		lastRecordSequence: -1,
		stats: createEmptyToolArgumentValidationStats(),
	};
	const seen = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== TOOL_ARGUMENT_VALIDATION_LOG_KIND || seen.has(entry.id))
			continue;
		const record = entry.data;
		if (!isToolArgumentValidationRecord(record)) continue;
		consumeToolArgumentValidationRecord(summary.stats, record);
		seen.add(entry.id);
	}
	let text: string | undefined;
	try {
		text = readOptionalBoundedTextFileSync(eventLogPath, TOOL_RECOVERY_EVENT_LIMITS.maxBytes, "Tool recovery log");
	} catch {
		return summary;
	}
	if (!text) return summary;
	seen.clear();
	const through = summary.lastRecordSequence;
	for (const line of text.split("\n")) {
		if (!line) continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isToolArgumentValidationLogRecord(record) || record.sessionId !== sessionId) continue;
		const sequence = getToolRecoveryRecordSequence(record);
		if (sequence <= through || seen.has(record.recordId)) continue;
		consumeToolArgumentValidationRecord(summary.stats, record);
		summary.lastRecordSequence = Math.max(summary.lastRecordSequence, sequence);
		seen.add(record.recordId);
	}
	return summary;
}

export function updatePersistedToolRecoveryStats(eventLogPath: string, record: ToolArgumentValidationLogRecord): void {
	const sequence = getToolRecoveryRecordSequence(record);
	if (sequence < 0) return;
	const summary = recoverToolValidationStats(eventLogPath, record.sessionId, [], sequence);
	if (sequence > summary.lastRecordSequence) {
		consumeToolArgumentValidationRecord(summary.stats, record);
		summary.lastRecordSequence = sequence;
	}
	writePersistedToolRecoveryStats(eventLogPath, summary);
}

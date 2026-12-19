import { isDeepStrictEqual } from "node:util";
import { isProcessOwnerRecord, judgeOwner, ownProcessOwner } from "../../kernel/reliability/owner-identity.ts";
import { MAX_PERSISTED_CUSTOM_ENTRY_BYTES } from "../storage/session-entry-persistence.ts";
import type { SessionAppendAnchor } from "../storage/session-snapshot.ts";
import { isPlainRecord } from "../util/value-guards.ts";
import { isLearningAuditRecord, isLearningWriteId, type LearningAuditRecord } from "./learning-audit.ts";

/** Both learning journals persist the process hostname as host, including on older records without startTime or machineId. */
export function learningJournalOwner() {
	const { hostname: host, ...identity } = ownProcessOwner();
	return { host, ...identity };
}

export type LearningJournalOwner = ReturnType<typeof learningJournalOwner>;

export function isLearningJournalOwner(value: unknown): value is LearningJournalOwner & Record<string, unknown> {
	if (!isPlainRecord(value) || typeof value.host !== "string") return false;
	const { pid, startTime, machineId } = value;
	return isProcessOwnerRecord({ pid, startTime, machineId });
}

export function learningOwnerStanding(owner: LearningJournalOwner) {
	return judgeOwner({ pid: owner.pid, hostname: owner.host, startTime: owner.startTime, machineId: owner.machineId });
}

export interface LearningWriteRecord {
	version: 1;
	id: string;
	sessionFile: string | null;
	anchor: SessionAppendAnchor;
	phase: "intent" | "settled" | "publishing" | "cancelled";
	planned: LearningAuditRecord;
	receipt?: LearningAuditRecord;
	/**
	 * The process that wrote the record last: an intent names its admitting process, so a sweep can tell an orphan from a
	 * live peer's intent; a publishing record names the process attempting the publication. `host` is the hostname (the
	 * persisted name); `startTime`/`machineId` complete the owner shape on newer records.
	 */
	publisher?: LearningJournalOwner & { ownerId: string; active: boolean };
}

const MAX_AUDIT_BYTES = MAX_PERSISTED_CUSTOM_ENTRY_BYTES - 4096;
export const MAX_LEARNING_WRITE_RECORD_BYTES = 2 * MAX_AUDIT_BYTES + 4096;

export function canonicalLearningWriteRecord(record: LearningWriteRecord): LearningWriteRecord {
	for (const audit of [record.planned, record.receipt]) {
		if (
			audit !== undefined &&
			(!isLearningAuditRecord(audit) || Buffer.byteLength(JSON.stringify(audit)) > MAX_AUDIT_BYTES)
		) {
			throw new Error("Learning audit is invalid or exceeds its publication bound");
		}
	}
	const text = JSON.stringify(record);
	if (Buffer.byteLength(text) > MAX_LEARNING_WRITE_RECORD_BYTES)
		throw new Error("Learning write journal exceeds its byte bound");
	return JSON.parse(text) as LearningWriteRecord;
}

export function parseLearningWriteRecord(value: unknown, id: string): LearningWriteRecord {
	if (
		!isPlainRecord(value) ||
		value.version !== 1 ||
		value.id !== id ||
		!isLearningWriteId(id) ||
		(value.sessionFile !== null && typeof value.sessionFile !== "string") ||
		!isPlainRecord(value.anchor) ||
		typeof value.anchor.sessionId !== "string" ||
		(value.anchor.leafId !== null && typeof value.anchor.leafId !== "string") ||
		!["intent", "settled", "publishing", "cancelled"].includes(String(value.phase)) ||
		!isLearningAuditRecord(value.planned) ||
		value.planned.id !== id ||
		((value.phase === "settled" || value.phase === "publishing") &&
			(!isLearningAuditRecord(value.receipt) || value.receipt.id !== id)) ||
		((value.phase === "publishing" || value.publisher !== undefined) &&
			(!isLearningJournalOwner(value.publisher) ||
				typeof value.publisher.active !== "boolean" ||
				typeof value.publisher.ownerId !== "string" ||
				!/^[a-f0-9-]{36}$/.test(value.publisher.ownerId)))
	)
		throw new Error("Invalid learning write journal");
	return canonicalLearningWriteRecord(value as unknown as LearningWriteRecord);
}

export function sameLearningWriteOutcome(left: LearningWriteRecord, right: LearningWriteRecord): boolean {
	return isDeepStrictEqual(
		JSON.parse(JSON.stringify({ ...left, phase: "settled", publisher: undefined })),
		JSON.parse(JSON.stringify({ ...right, phase: "settled", publisher: undefined })),
	);
}

export function sameLearningWriteIntent(left: LearningWriteRecord, right: LearningWriteRecord): boolean {
	return isDeepStrictEqual(
		{ id: left.id, sessionFile: left.sessionFile, anchor: left.anchor, planned: left.planned },
		{ id: right.id, sessionFile: right.sessionFile, anchor: right.anchor, planned: right.planned },
	);
}

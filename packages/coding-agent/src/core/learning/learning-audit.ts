import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SessionEntry, SessionManager } from "../../kernel/node.ts";
import type { LearningDecision } from "../autonomy/contracts.ts";
import {
	isOwnerPreferenceAttestation,
	type OwnerPreferenceAttestation,
} from "../memory/owner-preference-attestations.ts";
import { classifyCustomEntryPersisted } from "../session-entry-persistence.ts";
import { appendSessionSnapshot, getSessionSnapshots, type SessionSnapshotCodec } from "../session-snapshot.ts";
import { isRecordObject } from "../util/value-guards.ts";
import { type DurableChangeLayer, type DurableChangeProposal, isLearningDecision } from "./learning-gate.ts";
import type { ReflectionWrite } from "./reflection-engine.ts";

/**
 * Audit + rollback metadata for durable learning changes. Every reflection-sourced write that the
 * learning policy applies (or converts to a proposal) leaves one of these records in the session
 * log, so `/autonomy diagnostics` can explain what changed, why, and how to undo it — and
 * `rollbackLearningWrite` can execute the inverse operation.
 */

export type LearningRollbackKind =
	| "memory_remove"
	| "memory_restore"
	| "memory_add"
	| "okf_remove"
	| "okf_organize"
	| "archive_skill"
	| "skill_restore"
	| "script_or_automation_remove"
	| "extension_unload_restore";

export interface LearningRollbackPlan {
	kind: LearningRollbackKind;
	/** Text currently present because of the change (to remove/replace), or the skill name to archive. */
	target?: string;
	/** Original bytes to restore for a memory or file inverse. */
	previous?: string;
	/** Organization/memory rollback: the hot file `previous` was removed from; absent means the general file. */
	previousTarget?: "memory" | "project" | "user";
	/** Compare-and-delete guard for a structured record created by this exact audited write. */
	expectedDigest?: string;
	/** Extension inverse only: the previous definition was loaded. */
	restoreLoaded?: boolean;
	/** Organization rollback only: false when the OKF record predated this hot-memory move. */
	removeOkf?: boolean;
	instructions: string;
}

// "apply_failed" is distinct from "apply": the gate decided to apply, but the underlying write tool
// (e.g. the memory tool) refused it (budget exceeded, drift, threat) without throwing. It must never
// be treated as "apply" by a rollback-eligibility check. A partial_apply/outcome_unknown reason
// retains possible or confirmed storage effects without claiming that the requested write completed.
export type LearningAuditAction = "apply" | "apply_failed" | "propose" | "rollback";

/** reasonCode for an "apply_failed" audit — distinct from the gate's own reasonCode (e.g.
 * "eligible_auto_apply") so the record is honest about WHERE it stopped: the gate approved the
 * write, but the write tool refused it after the fact. */
export const APPLY_WRITE_REFUSED_REASON_CODE = "apply_write_refused";

export interface LearningAuditRecord {
	id: string;
	proposalId: string;
	layer: DurableChangeLayer;
	action: LearningAuditAction;
	summary: string;
	reasonCode: string;
	decision: LearningDecision;
	rollback?: LearningRollbackPlan;
	ownerPreference?: OwnerPreferenceAttestation;
	/** For action "rollback": the audit id of the applied change this record undoes. */
	rollbackOf?: string;
	createdAt: string;
}

function describeWrite(write: ReflectionWrite): string {
	switch (write.kind) {
		case "memory_add":
			return `Add ${write.section} memory: ${write.text}`;
		case "okf_add":
			return `Add OKF ${write.type}: ${write.title}`;
		case "okf_organize":
			return `Organize MEMORY fact into OKF ${write.type}: ${write.title}`;
		case "memory_replace":
			return `Replace memory "${write.target}" with "${write.text}"`;
		case "memory_remove":
			return `Remove memory: ${write.target}`;
		case "promote_skill":
			return `Promote skill "${write.name}": ${write.description}`;
	}
}

export function describeReflectionWrite(write: ReflectionWrite): Pick<DurableChangeProposal, "layer" | "summary"> {
	return { layer: write.kind === "promote_skill" ? "skill" : "memory", summary: describeWrite(write) };
}

/**
 * Contradiction count a reflection write carries against existing durable knowledge. A
 * `memory_replace`/`memory_remove` is only emitted when the reflection engine CONFRONTS an existing
 * fact (it supersedes or deletes it) — that supersession is the gate's contradiction signal, so such
 * a write must route through approval rather than silently overwriting prior memory. A `memory_add`
 * or `promote_skill` is purely additive and contradicts nothing.
 */
export function contradictionsForReflectionWrite(write: ReflectionWrite): number {
	switch (write.kind) {
		case "memory_replace":
		case "memory_remove":
			return 1;
		case "memory_add":
		case "okf_add":
		case "okf_organize":
		case "promote_skill":
			return 0;
	}
}

export function rollbackPlanForReflectionWrite(
	write: Exclude<ReflectionWrite, { kind: "promote_skill" }>,
): LearningRollbackPlan {
	switch (write.kind) {
		case "memory_add":
			return {
				kind: "memory_remove",
				target: write.text,
				instructions: `Remove the added ${write.section} memory text.`,
			};
		case "okf_add":
			return {
				kind: "okf_remove",
				target: `${write.type}\0${write.title}`,
				instructions: "Remove the added structured OKF memory record.",
			};
		case "okf_organize":
			return {
				kind: "okf_organize",
				target: `${write.type}\0${write.title}`,
				previous: write.sourceText,
				removeOkf: true,
				instructions: "Restore the exact hot-memory source first, then remove only the audited OKF record.",
			};
		case "memory_replace":
			return {
				kind: "memory_restore",
				target: write.text,
				previous: write.target,
				instructions: "Replace the new memory text with the original text it overwrote.",
			};
		case "memory_remove":
			return {
				kind: "memory_add",
				previous: write.target,
				previousTarget: write.section === "USER" ? "user" : "memory",
				instructions:
					write.section === "USER"
						? "Re-add the removed text to the USER memory section."
						: "Re-add the removed text to the MEMORY file (it may originally have lived in USER).",
			};
	}
}

const AUDIT_ACTIONS: readonly string[] = ["apply", "apply_failed", "propose", "rollback"];
const ROLLBACK_KINDS: readonly string[] = [
	"memory_remove",
	"memory_restore",
	"memory_add",
	"okf_remove",
	"okf_organize",
	"archive_skill",
	"skill_restore",
	"script_or_automation_remove",
	"extension_unload_restore",
];
const LAYERS: readonly string[] = ["memory", "skill", "prompt", "extension", "tool", "script", "settings", "source"];

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

function isLearningRollbackPlan(value: unknown): value is LearningRollbackPlan {
	if (!isRecordObject(value)) return false;
	if (typeof value.kind !== "string" || !ROLLBACK_KINDS.includes(value.kind)) return false;
	if (!isOptionalString(value.target) || !isOptionalString(value.previous)) return false;
	if (
		value.previousTarget !== undefined &&
		value.previousTarget !== "memory" &&
		value.previousTarget !== "project" &&
		value.previousTarget !== "user"
	) {
		return false;
	}
	if (!isOptionalString(value.expectedDigest)) return false;
	if (
		value.restoreLoaded !== undefined &&
		(value.kind !== "extension_unload_restore" || typeof value.restoreLoaded !== "boolean")
	)
		return false;
	if (value.removeOkf !== undefined && typeof value.removeOkf !== "boolean") return false;
	return typeof value.instructions === "string";
}

export function isLearningAuditRecord(value: unknown): value is LearningAuditRecord {
	if (!isRecordObject(value)) return false;
	if (typeof value.id !== "string" || value.id.length === 0) return false;
	if (typeof value.proposalId !== "string") return false;
	if (typeof value.layer !== "string" || !LAYERS.includes(value.layer)) return false;
	if (typeof value.action !== "string" || !AUDIT_ACTIONS.includes(value.action)) return false;
	if (typeof value.summary !== "string" || typeof value.reasonCode !== "string") return false;
	if (!isLearningDecision(value.decision)) return false;
	if (value.action === "apply" && (value.decision.kind === "proposal" || value.decision.requiresApproval)) {
		return false;
	}
	if (value.action === "propose" && value.decision.kind !== "proposal") {
		return false;
	}
	if (value.action === "rollback") {
		if (typeof value.rollbackOf !== "string" || value.rollbackOf.trim().length === 0) return false;
	} else if (value.rollbackOf !== undefined) {
		return false;
	}
	if (value.rollback !== undefined && !isLearningRollbackPlan(value.rollback)) return false;
	if (value.ownerPreference !== undefined && !isOwnerPreferenceAttestation(value.ownerPreference)) return false;
	return typeof value.createdAt === "string";
}

export function cloneLearningAuditRecordForStorage(record: LearningAuditRecord): LearningAuditRecord {
	return {
		...record,
		decision: { ...record.decision },
		...(record.ownerPreference ? { ownerPreference: { ...record.ownerPreference } } : {}),
		...(record.rollback ? { rollback: { ...record.rollback } } : {}),
	};
}

export const LEARNING_AUDIT_CUSTOM_TYPE = "learning_audit";

/** Audit identities name effects, independently of batch timing, history length or process lifetime. */
export function createLearningAuditId(): string {
	return `audit-${randomUUID()}`;
}

/** Only UUID-shaped audit IDs may name durable writes. Display-only audit history accepts older ID formats. */
export function isLearningWriteId(id: string): boolean {
	return /^audit-[a-f0-9-]{36}$/.test(id);
}

export function confirmLearningEntry(manager: SessionManager, id: string, customType: string, data: unknown): boolean {
	if (!manager.isPersisted()) return true;
	const state = classifyCustomEntryPersisted(manager, id, customType, (stored) => isDeepStrictEqual(stored, data));
	if (state === "conflict") throw new Error(`Learning entry '${customType}' conflicts with the session ledger`);
	return state === "persisted";
}

const LEARNING_AUDIT_SNAPSHOT_CODEC: SessionSnapshotCodec<LearningAuditRecord, "record"> = {
	customType: LEARNING_AUDIT_CUSTOM_TYPE,
	valueKey: "record",
	isValue: isLearningAuditRecord,
	clone: cloneLearningAuditRecordForStorage,
};

export function appendLearningAuditSnapshot(
	sessionManager: Pick<SessionManager, "appendCustomEntry">,
	record: LearningAuditRecord,
): string {
	return appendSessionSnapshot(sessionManager, LEARNING_AUDIT_SNAPSHOT_CODEC, record);
}

export function getLearningAuditSnapshots(entries: readonly SessionEntry[]): LearningAuditRecord[] {
	return getSessionSnapshots(entries, LEARNING_AUDIT_SNAPSHOT_CODEC);
}

/**
 * Branch-level delivery receipt scanning and idempotency helpers for background tool tasks and background workers.
 * Treats committed `background-tool-completion` / `background-worker-completion` custom messages on the active
 * branch as durable delivery proof even when a separate receipt write failed or crashed before landing.
 */

import type { SessionEntry, SessionManager } from "../kernel/node.ts";
import { BACKGROUND_TOOL_COMPLETION_TYPE } from "./background-tool-handoff-text.ts";
import { BACKGROUND_WORKER_COMPLETION_CUSTOM_TYPE } from "./proof/proof-sheet.ts";
import { hasOnlyKeys, isPlainRecord } from "./util/value-guards.ts";

export const BACKGROUND_TOOL_TASK_CUSTOM_TYPE = "background_tool_task";
/** Compact post-notification receipt; the preceding terminal snapshot remains the sole output owner. */
export const BACKGROUND_TOOL_TASK_DELIVERY_CUSTOM_TYPE = "background_tool_task_delivery";

const TASK_ID_PATTERN = /^tool-task-([1-9]\d*)$/;
const DELIVERY_RECEIPT_KEYS = ["sessionId", "taskId", "completedAt", "terminalDelivery"] as const;

export function taskNumber(taskId: string): number | undefined {
	const match = TASK_ID_PATTERN.exec(taskId);
	if (!match) return undefined;
	const value = Number(match[1]);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function backgroundToolDeliveryIdentity(sessionId: string, taskId: string, completedAt: string): string {
	return `${sessionId}\0${taskId}\0${completedAt}`;
}

function deliveryReceiptIdentity(value: unknown): string | undefined {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, DELIVERY_RECEIPT_KEYS)) return undefined;
	if (
		typeof value.sessionId !== "string" ||
		value.sessionId.length === 0 ||
		typeof value.taskId !== "string" ||
		taskNumber(value.taskId) === undefined ||
		typeof value.completedAt !== "string" ||
		!Number.isFinite(Date.parse(value.completedAt)) ||
		value.terminalDelivery !== "delivered"
	) {
		return undefined;
	}
	return backgroundToolDeliveryIdentity(value.sessionId, value.taskId, value.completedAt);
}

function terminalRecordDeliveryIdentity(value: unknown): string | undefined {
	if (
		!isPlainRecord(value) ||
		typeof value.sessionId !== "string" ||
		typeof value.taskId !== "string" ||
		typeof value.completedAt !== "string"
	) {
		return undefined;
	}
	return backgroundToolDeliveryIdentity(value.sessionId, value.taskId, value.completedAt);
}

/** Collects `${sessionId}\0${taskId}\0${completedAt}` identities already committed in `background-tool-completion` branch entries. */
export function deliveredBackgroundToolCompletionIdentities(entries: readonly SessionEntry[]): Set<string> {
	const delivered = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== BACKGROUND_TOOL_COMPLETION_TYPE) continue;
		if (!isPlainRecord(entry.details) || !Array.isArray(entry.details.records)) continue;
		for (const item of entry.details.records) {
			if (!isPlainRecord(item)) continue;
			if (
				typeof item.sessionId === "string" &&
				item.sessionId.length > 0 &&
				typeof item.taskId === "string" &&
				typeof item.completedAt === "string" &&
				item.completedAt.length > 0
			) {
				delivered.add(backgroundToolDeliveryIdentity(item.sessionId, item.taskId, item.completedAt));
			}
		}
	}
	return delivered;
}

function collectBackgroundWorkerAttemptIds(
	entries: readonly SessionEntry[],
	predicate: (item: Record<string, unknown>) => boolean,
): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== BACKGROUND_WORKER_COMPLETION_CUSTOM_TYPE) continue;
		if (!isPlainRecord(entry.details) || !Array.isArray(entry.details.records)) continue;
		for (const item of entry.details.records) {
			if (
				isPlainRecord(item) &&
				predicate(item) &&
				typeof item.attemptId === "string" &&
				item.attemptId.length > 0
			) {
				ids.add(item.attemptId);
			}
		}
	}
	return ids;
}

/** Collects `attemptId`s already committed in `background-worker-completion` custom messages on the active branch. */
export function deliveredBackgroundWorkerAttemptIds(entries: readonly SessionEntry[]): Set<string> {
	return collectBackgroundWorkerAttemptIds(entries, () => true);
}

/** Filters unlanded durable pending terminals and forwards them for replay. */
export function replayUnlandedPendingTerminals<
	T extends { readonly notificationId: string; readonly record: { readonly attemptId?: string } },
>(
	entries: readonly SessionEntry[],
	pending: readonly T[],
	markDelivered: (ids: readonly string[]) => void,
	isHeld: (attemptId: string | undefined) => boolean,
	recordTerminal: (notification: T) => void,
): void {
	for (const n of filterAndAckLandedTerminals(entries, pending, markDelivered)) {
		if (!isHeld(n.record.attemptId)) recordTerminal(n);
	}
}

/** Filters pending terminal notifications against committed branch receipts and auto-acks any already landed. */
export function filterAndAckLandedTerminals<
	T extends { readonly notificationId: string; readonly record: { readonly attemptId?: string } },
>(entries: readonly SessionEntry[], pending: readonly T[], markDelivered: (ids: readonly string[]) => void): T[] {
	const landedAttempts = deliveredBackgroundWorkerAttemptIds(entries);
	const alreadyDeliveredIds: string[] = [];
	const remaining: T[] = [];
	for (const notification of pending) {
		const attemptId = notification.record.attemptId;
		if (attemptId !== undefined && landedAttempts.has(attemptId)) {
			alreadyDeliveredIds.push(notification.notificationId);
		} else {
			remaining.push(notification);
		}
	}
	if (alreadyDeliveredIds.length > 0) {
		try {
			markDelivered(alreadyDeliveredIds);
		} catch {
			// Best effort: active branch scan remains idempotent on next resume.
		}
	}
	return remaining;
}

/**
 * Read task snapshots plus compact delivery receipts and committed completion wake-ups on the active branch
 * without rebuilding model context. An exact receipt or completion entry projects its matching full terminal
 * snapshot as delivered; it never replaces the snapshot or its output.
 */
export function loadBackgroundToolTaskRecordsNewestFirst(
	sessionManager: Pick<SessionManager, "getLatestCustomEntryOnBranch"> & Partial<Pick<SessionManager, "getBranch">>,
): unknown[] {
	const delivered = sessionManager.getBranch
		? deliveredBackgroundToolCompletionIdentities(sessionManager.getBranch())
		: new Set<string>();
	let deliveryFromId: string | undefined;
	for (;;) {
		const entry = sessionManager.getLatestCustomEntryOnBranch(
			BACKGROUND_TOOL_TASK_DELIVERY_CUSTOM_TYPE,
			deliveryFromId,
		);
		if (!entry) break;
		const identity = deliveryReceiptIdentity(entry.data);
		if (identity) delivered.add(identity);
		if (entry.parentId === null) break;
		deliveryFromId = entry.parentId;
	}
	const records: unknown[] = [];
	let fromId: string | undefined;
	for (;;) {
		const entry = sessionManager.getLatestCustomEntryOnBranch(BACKGROUND_TOOL_TASK_CUSTOM_TYPE, fromId);
		if (!entry) return records;
		const identity = terminalRecordDeliveryIdentity(entry.data);
		records.push(
			identity && delivered.has(identity) && isPlainRecord(entry.data)
				? { ...entry.data, terminalDelivery: "delivered" }
				: entry.data,
		);
		if (entry.parentId === null) return records;
		fromId = entry.parentId;
	}
}

/**
 * Branch-level delivery receipt scanning and idempotency helpers for background tool tasks and background workers.
 * Treats committed `background-tool-completion` / `background-worker-completion` custom messages on the active
 * branch as durable delivery proof even when a separate receipt write failed or crashed before landing.
 */

import { BACKGROUND_TOOL_COMPLETION_TYPE } from "../../kernel/background-tool-handoff-text.ts";
import type { SessionEntry, SessionManager } from "../../kernel/node.ts";
import { BACKGROUND_WORKER_COMPLETION_CUSTOM_TYPE } from "../proof/proof-sheet.ts";
import { hasOnlyKeys, isPlainRecord } from "../util/value-guards.ts";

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

export function isTaskTimestamp(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function hasBackgroundToolIdentity(
	value: Record<string, unknown>,
): value is Record<string, unknown> & { sessionId: string; taskId: string } {
	return (
		typeof value.sessionId === "string" &&
		value.sessionId.length > 0 &&
		typeof value.taskId === "string" &&
		taskNumber(value.taskId) !== undefined
	);
}

function terminalIdentity(value: Record<string, unknown>): string | undefined {
	const { sessionId, taskId, completedAt } = value;
	if (
		typeof sessionId !== "string" ||
		!sessionId ||
		typeof taskId !== "string" ||
		typeof completedAt !== "string" ||
		!completedAt
	)
		return undefined;
	return `${sessionId}\0${taskId}\0${completedAt}`;
}

/** Both compact receipts and committed wake-ups prove delivery of an exact terminal generation. */
export function deliveredBackgroundToolCompletionIdentities(entries: readonly SessionEntry[]): Set<string> {
	const delivered = new Set<string>();
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === BACKGROUND_TOOL_TASK_DELIVERY_CUSTOM_TYPE) {
			const value = entry.data;
			if (
				isPlainRecord(value) &&
				hasOnlyKeys(value, DELIVERY_RECEIPT_KEYS) &&
				hasBackgroundToolIdentity(value) &&
				isTaskTimestamp(value.completedAt) &&
				value.terminalDelivery === "delivered"
			)
				delivered.add(terminalIdentity(value)!);
		}
		if (entry.type !== "custom_message" || entry.customType !== BACKGROUND_TOOL_COMPLETION_TYPE) continue;
		if (!isPlainRecord(entry.details) || !Array.isArray(entry.details.records)) continue;
		for (const item of entry.details.records) {
			const identity = isPlainRecord(item) && terminalIdentity(item);
			if (identity) delivered.add(identity);
		}
	}
	return delivered;
}

/** Committed worker completions on the active branch. */
export function deliveredBackgroundWorkerAttemptIds(entries: readonly SessionEntry[]): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== BACKGROUND_WORKER_COMPLETION_CUSTOM_TYPE) continue;
		if (!isPlainRecord(entry.details) || !Array.isArray(entry.details.records)) continue;
		for (const item of entry.details.records) {
			if (isPlainRecord(item) && typeof item.attemptId === "string" && item.attemptId) ids.add(item.attemptId);
		}
	}
	return ids;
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
export function loadBackgroundToolTaskRecordsNewestFirst(sessionManager: Pick<SessionManager, "getBranch">): unknown[] {
	const branch = sessionManager.getBranch();
	const delivered = deliveredBackgroundToolCompletionIdentities(branch);
	const records: unknown[] = [];
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "custom" || entry.customType !== BACKGROUND_TOOL_TASK_CUSTOM_TYPE) continue;
		const value = entry.data;
		if (isPlainRecord(value)) {
			const identity = terminalIdentity(value);
			if (identity && delivered.has(identity)) {
				records.push({ ...value, terminalDelivery: "delivered" });
				continue;
			}
		}
		records.push(value);
	}
	return records;
}

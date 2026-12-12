/**
 * Capacity management for orchestration notifications: identifies delivered notifications that are
 * not structurally bound to a retained approval (`approval-requested:*`) or retained attempt
 * (`worker-terminal:*`), and evicts the oldest unbound delivered entries before refusing capacity.
 */

import { MAX_ORCHESTRATION_NOTIFICATIONS } from "./contracts.ts";
import { assertRecordHasCapacity } from "./task-runtime-projection.ts";
import {
	DurableTaskRuntimeError,
	type NotificationRuntimeState,
	type TaskRuntimeProjection,
} from "./task-runtime-state.ts";
import { WORKER_TERMINAL_NOTIFICATION_PREFIX } from "./worker-terminal-notification.ts";

export const APPROVAL_NOTIFICATION_PREFIX = "approval-requested:";

export function approvalNotificationId(approvalId: string): string {
	return APPROVAL_NOTIFICATION_PREFIX + approvalId;
}

/**
 * True when `notification` is delivered and neither a retained approval's `approval-requested:*`
 * nor a retained attempt's `worker-terminal:*`. `released` treats records slated for deletion in
 * the same retention pass as no longer retained.
 */
export function isUnboundDeliveredNotification(
	state: Pick<TaskRuntimeProjection, "approvals" | "attempts">,
	notification: NotificationRuntimeState,
	released?: {
		readonly approvalIds: ReadonlySet<string>;
		readonly attemptIds: ReadonlySet<string>;
	},
): boolean {
	if (notification.status !== "delivered") return false;
	const id = notification.notificationId;
	if (id.startsWith(APPROVAL_NOTIFICATION_PREFIX)) {
		const approvalId = id.slice(APPROVAL_NOTIFICATION_PREFIX.length);
		return !Object.hasOwn(state.approvals, approvalId) || (released?.approvalIds.has(approvalId) ?? false);
	}
	if (id.startsWith(WORKER_TERMINAL_NOTIFICATION_PREFIX)) {
		const attemptId = id.slice(WORKER_TERMINAL_NOTIFICATION_PREFIX.length);
		return !Object.hasOwn(state.attempts, attemptId) || (released?.attemptIds.has(attemptId) ?? false);
	}
	return true;
}

function compareNotificationAge(left: NotificationRuntimeState, right: NotificationRuntimeState): number {
	const leftDelivered = Date.parse(left.deliveredAt ?? left.createdAt);
	const rightDelivered = Date.parse(right.deliveredAt ?? right.createdAt);
	if (leftDelivered !== rightDelivered) return leftDelivered - rightDelivered;
	const leftCreated = Date.parse(left.createdAt);
	const rightCreated = Date.parse(right.createdAt);
	if (leftCreated !== rightCreated) return leftCreated - rightCreated;
	return left.notificationId < right.notificationId ? -1 : left.notificationId > right.notificationId ? 1 : 0;
}

/** Called under the append lock or during replay, with the reducer's tracked notification map. */
export function enqueuePendingNotification(
	state: TaskRuntimeProjection,
	notificationId: string,
	objectiveId: string,
	attemptId: string | undefined,
	message: string,
	createdAt: string,
): void {
	const notifications = state.notifications as Record<string, NotificationRuntimeState>;
	if (notifications[notificationId])
		throw new DurableTaskRuntimeError(`Notification '${notificationId}' already exists.`);
	const overflow = Object.keys(notifications).length - MAX_ORCHESTRATION_NOTIFICATIONS + 1;
	if (overflow > 0) {
		const evictable = Object.values(notifications)
			.filter((n) => isUnboundDeliveredNotification(state, n))
			.sort(compareNotificationAge);
		for (const victim of evictable.slice(0, overflow)) {
			delete notifications[victim.notificationId];
		}
	}
	assertRecordHasCapacity(notifications, MAX_ORCHESTRATION_NOTIFICATIONS, "notification");
	notifications[notificationId] = {
		notificationId,
		objectiveId,
		...(attemptId ? { attemptId } : {}),
		status: "pending",
		message,
		createdAt,
	};
}

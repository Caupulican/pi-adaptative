// A final answer is gradable only once work, delivery and accounting share a stable cursor.
import { setTimeout as delay } from "node:timers/promises";
import { terminalAttemptStatus } from "../../packages/coding-agent/src/core/orchestration/task-runtime-state.ts";
import { deliverableWorkerReceipt } from "../../packages/coding-agent/src/core/orchestration/worker-receipt-publication.ts";
import { isPlainRecord } from "../../packages/coding-agent/src/core/util/value-guards.ts";

export function settlementBlockers(session, state) {
	const resources = session.getResourceSnapshot();
	const w = resources.workers;
	const usage = session.getDurableCumulativeUsage();
	const attemptList = Object.values(state?.attempts ?? {});
	const blockers = [];
	if (!usage.settled && usage.history !== "unavailable") blockers.push("usage");
	if (!session.nativeActivity.isSettled()) blockers.push("nativeActivity");
	if (attemptList.some((a) => !terminalAttemptStatus(a.status))) blockers.push("attempts");
	if (attemptList.some((a) => isPlainRecord(a?.usageReceipts) && Object.keys(a.usageReceipts).length > 0))
		blockers.push("usageReceipts");
	if (attemptList.some((a) => isPlainRecord(a?.parentWrites) && Object.keys(a.parentWrites).length > 0))
		blockers.push("parentWrites");
	// Do not wait on parentReviewRequired receipts; they await explicit parent review and would hang settlement.
	if (isPlainRecord(state?.tasks) && attemptList.some((a) => {
		const candidate = deliverableWorkerReceipt(state, a);
		return candidate !== undefined && !candidate.parentReviewRequired;
	})) blockers.push("workerReceipts");
	if (Object.values(state?.notifications ?? {}).some((n) => n.status === "pending")) blockers.push("notifications");
	if (w?.ingressPromiseCount) blockers.push("ingress");
	if (w?.executionPromiseCount) blockers.push("execution");
	if (w?.inFlightLedgerCount) blockers.push("ledger");
	if (w?.pendingPhysicalCleanups?.length) blockers.push("physicalCleanup");
	if (w?.pendingTerminalHandoffCount) blockers.push("terminalHandoffs");
	if (w?.executingHolds?.length) blockers.push("executingHolds");
	if (w?.scheduler && (w.scheduler.queuedCount || w.scheduler.deferredCount || w.scheduler.preflightPromiseCount ||
		w.scheduler.runningPromiseCount || w.scheduler.pendingCancellationCount)) blockers.push("scheduler");
	if (w?.control && (w.control.reconcilingTaskBearingCount || w.control.scheduledReconciliationCount))
		blockers.push("reconciliation");
	if (resources.terminalHandoffs?.pendingDeliveries || resources.terminalHandoffs?.activeDeliveryIdentities)
		blockers.push("parentDeliveries");
	if (resources.backgroundToolTasks && (resources.backgroundToolTasks.physicalExecutions ||
		resources.backgroundToolTasks.queuedNotifications || resources.backgroundToolTasks.activeNotificationRecords ||
		resources.backgroundToolTasks.notificationDrainActive || resources.backgroundToolTasks.notificationRetryActive))
		blockers.push("backgroundTools");
	const tools = resources.backgroundToolTasks;
	if (tools?.notificationsParked === true && (tools.queuedNotifications > 0 || tools.activeNotificationRecords > 0) &&
		!tools.physicalExecutions && !tools.notificationDrainActive && !tools.notificationRetryActive)
		blockers.push("parkedBackgroundDelivery");
	if (resources.foregroundRecovery && (resources.foregroundRecovery.activeRuns || resources.foregroundRecovery.retrying))
		blockers.push("foreground");
	return blockers;
}

export async function settledTurn(session, manager, prompt, timing) {
	const previous = manager.getLeafId();
	timing?.phase("foreground");
	await session.prompt(prompt);
	timing?.phase("settling", ["foreground"]);
	let stable;
	for (;;) {
		await session.waitForForegroundIdle();
		const state = session.backgroundLanes.getTaskRuntimeSnapshot();
		const blockers = settlementBlockers(session, state);
		if (blockers.includes("parkedBackgroundDelivery") &&
			blockers.every((blocker) => blocker === "backgroundTools" || blocker === "parkedBackgroundDelivery")) {
			timing?.phase("blocked", ["parkedBackgroundDelivery"]);
			throw new Error("Background tool delivery is parked with unresolved output; task activity or session resume is required before grading.");
		}
		const cursor = `${manager.getLeafId()}/${state?.lastOrdinal ?? 0}`;
		if (!blockers.length && stable === cursor) break;
		stable = blockers.length ? undefined : cursor;
		timing?.phase("settling", blockers.length ? blockers : ["stableCursor"]);
		await delay(150);
	}
	timing?.phase("grading");
	const branch = manager.getBranch();
	const boundary = previous ? branch.findIndex((e) => e.id === previous) : -1;
	const last = branch
		.slice(boundary + 1)
		.findLast((e) => e.type === "message" && e.message.role === "assistant")?.message;
	if ((previous && boundary < 0) || last?.stopReason !== "stop")
		throw new Error(`Assistant ended with ${last?.stopReason ?? "no response"}`);
	return (Array.isArray(last.content) ? last.content : [])
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

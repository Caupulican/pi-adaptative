import { currentStorageRecord } from "../../kernel/session/worker-storage-identity.ts";
import { validateAttemptUsageSnapshot } from "../orchestration/attempt-usage.ts";
import {
	type AttemptUsageAccounting,
	projectAttemptUsageEvent,
	reconcileAttemptUsageAccounting,
} from "../orchestration/attempt-usage-generations.ts";
import type { AttemptUsageSnapshot, OrchestrationEvent } from "../orchestration/contracts.ts";
import type { OrchestrationEventStore } from "../orchestration/event-store.ts";
import {
	type ModelTransferRecord,
	modelTransferFromValue,
	modelTransferSuccessorPayload,
} from "../orchestration/model-transfer.ts";
import { sessionRetentionArchives } from "../orchestration/retention-archive.ts";
import { retentionArchiveIdsField } from "../orchestration/retention-event.ts";
import type { AttemptUsageReceipt } from "../orchestration/task-runtime-state.ts";
import { type WorkerReceiptOrigin, workerReceiptOriginFromValue } from "../orchestration/worker-receipt-origin.ts";
import { isPlainRecord } from "../util/value-guards.ts";

export type HistoricalWorkerReceipt = Omit<AttemptUsageReceipt, "leaseId" | "fencingToken">;

export interface HistoricalWorkerAttempt {
	attemptId: string;
	taskId: string;
	agentId?: string;
	dispatch: { receiptOrigin?: WorkerReceiptOrigin };
	modelTransfer?: ModelTransferRecord;
	usage?: AttemptUsageSnapshot;
	accounting?: AttemptUsageAccounting;
	usageReceipts: Map<string, HistoricalWorkerReceipt>;
}

export interface HistoricalWorkerContext {
	provider: string;
	sessionId: string;
	sessionFile?: string;
	cwd: string;
}

export interface HistoricalWorkerAccountingState {
	attempts: Map<string, HistoricalWorkerAttempt>;
	tasks: Map<string, { objectiveId: string }>;
	agents: Map<string, { resumeContext: HistoricalWorkerContext }>;
}

function record(value: unknown, label: string): Record<string, unknown> {
	if (!isPlainRecord(value)) throw new Error(`Invalid archived ${label}.`);
	return value;
}

function identity(value: unknown, label: string): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value !== value.trim() ||
		value.length > 4096 ||
		value.includes("\0")
	)
		throw new Error(`Invalid archived ${label}.`);
	return value;
}

function usage(value: unknown): AttemptUsageSnapshot {
	return validateAttemptUsageSnapshot(record(value, "worker usage"));
}

function context(value: unknown): HistoricalWorkerContext {
	const source = record(value, "worker context");
	return {
		provider: identity(source.provider, "worker provider"),
		sessionId: identity(source.sessionId, "worker session"),
		cwd: identity(source.cwd, "worker cwd"),
		...(source.sessionFile !== undefined ? { sessionFile: identity(source.sessionFile, "worker file") } : {}),
	};
}

function readAttempt(source: Record<string, unknown>): HistoricalWorkerAttempt {
	const dispatch = record(source.dispatch, "dispatch");
	const receipts = new Map<string, HistoricalWorkerReceipt>();
	for (const [key, raw] of Object.entries(
		source.usageReceipts === undefined ? {} : record(source.usageReceipts, "receipts"),
	)) {
		const item = record(raw, "receipt");
		const receiptId = identity(item.receiptId, "receipt identity");
		if (receiptId !== key || (item.kind !== "baseline" && item.kind !== "increase"))
			throw new Error("Invalid archived worker receipt identity.");
		receipts.set(key, {
			receiptId,
			kind: item.kind,
			usage: usage(item.usage),
			recordedAt: identity(item.recordedAt, "receipt time"),
		});
	}
	const accounting =
		source.usageAccounting === undefined
			? undefined
			: reconcileAttemptUsageAccounting(
					undefined,
					record(source.usageAccounting, "usage accounting") as unknown as AttemptUsageAccounting,
				);
	return {
		attemptId: identity(source.attemptId, "attempt identity"),
		taskId: identity(source.taskId, "task identity"),
		...(source.agentId !== undefined ? { agentId: identity(source.agentId, "agent identity") } : {}),
		dispatch: {
			...(dispatch.receiptOrigin !== undefined
				? { receiptOrigin: workerReceiptOriginFromValue(dispatch.receiptOrigin) }
				: {}),
		},
		...(accounting ? { accounting, usage: accounting.total } : {}),
		usageReceipts: receipts,
		...(source.modelTransfer === undefined
			? {}
			: { modelTransfer: modelTransferFromValue(source.modelTransfer, "archived model transfer") }),
	};
}

function readTask(state: HistoricalWorkerAccountingState, raw: unknown, key?: string): void {
	const task = record(raw, "task");
	if (key !== undefined && task.taskId !== key) throw new Error("Archived task key conflicts with its identity.");
	state.tasks.set(identity(task.taskId, "task identity"), {
		objectiveId: identity(task.objectiveId, "objective identity"),
	});
}

function readAgent(state: HistoricalWorkerAccountingState, raw: unknown, key?: string): void {
	const agent = record(raw, "agent");
	if (key !== undefined && agent.agentId !== key) throw new Error("Archived agent key conflicts with its identity.");
	state.agents.set(identity(agent.agentId, "agent identity"), { resumeContext: context(agent.resumeContext) });
}

/**
 * Reads the tasks, attempts and agents of one record set: the snapshot's own, or the released slice of an archive. With
 * `onlyAbsent`, an id the state already holds is skipped, so an archived copy never overwrites a live record.
 */
function readRecordSet(
	state: HistoricalWorkerAccountingState,
	records: Readonly<Record<string, unknown>>,
	onlyAbsent: boolean,
): void {
	for (const [key, value] of Object.entries(record(records.tasks, "tasks"))) {
		if (onlyAbsent && state.tasks.has(key)) continue;
		readTask(state, record(value, "task state").task, key);
	}
	const checkpoints = record(records.checkpoints, "checkpoints");
	for (const [key, value] of Object.entries(record(records.attempts, "attempts"))) {
		if (onlyAbsent && state.attempts.has(key)) continue;
		const source = record(value, "attempt");
		const attempt = readAttempt(source);
		if (attempt.attemptId !== key) throw new Error("Archived attempt key conflicts with its identity.");
		if (!attempt.usage) {
			const ids = source.checkpointIds;
			if (!Array.isArray(ids)) throw new Error("Invalid archived checkpoint identities.");
			for (const id of ids) {
				const checkpoint = checkpoints[identity(id, "checkpoint identity")];
				if (isPlainRecord(checkpoint) && checkpoint.usage !== undefined) attempt.usage = usage(checkpoint.usage);
			}
		}
		state.attempts.set(key, attempt);
	}
	// Earlier archives lack agent records. Snapshots always include the agent map.
	if (onlyAbsent && records.agents === undefined) return;
	for (const [key, value] of Object.entries(record(records.agents, "agents"))) {
		if (onlyAbsent && state.agents.has(key)) continue;
		readAgent(state, value, key);
	}
}

/** Read accounting facts only. Retired execution tools/policies are never re-admitted or revalidated. */
export function readHistoricalWorkerAccountingState(store: OrchestrationEventStore): HistoricalWorkerAccountingState {
	const snapshot = store.readProjectionSnapshot();
	const state: HistoricalWorkerAccountingState = { attempts: new Map(), tasks: new Map(), agents: new Map() };
	if (snapshot) {
		const raw = snapshot.projection;
		readRecordSet(state, raw, false);
		const { retentionArchiveIds } = retentionArchiveIdsField(raw);
		for (const archive of sessionRetentionArchives(store.rootDir, store.sessionId, retentionArchiveIds)) {
			// Verified as written; read with the paths the bundle holds now, as the store reads its own records.
			const archiveRecords = record(currentStorageRecord(store.storage, archive.records), "archive records");
			readRecordSet(state, archiveRecords, true);
		}
	}
	const events = snapshot ? store.readAfter(snapshot.throughOrdinal) : store.readAll();
	for (const event of events) applyAccountingEvent(state, event);
	return state;
}

function applyAccountingEvent(state: HistoricalWorkerAccountingState, event: OrchestrationEvent): void {
	const payload = event.payload;
	if (event.type === "task.created" || event.type === "task.attempt_prepared") readTask(state, payload.task);
	if (event.type === "agent.registered") readAgent(state, payload.agent);
	if (event.type === "attempt.queued" || event.type === "task.attempt_prepared") {
		const attempt = readAttempt({ ...payload, usageReceipts: {} });
		state.attempts.set(attempt.attemptId, attempt);
		return;
	}
	if (event.type === "model_transfer.requested") {
		const transfer = modelTransferFromValue(payload, "archived model transfer");
		const source = state.attempts.get(transfer.sourceAttemptId);
		if (!source || source.taskId !== transfer.taskId || transfer.status !== "requested")
			throw new Error("Archived model transfer names an unknown source attempt.");
		source.modelTransfer = transfer;
		return;
	}
	if (event.type === "model_transfer.successor_admitted") {
		const source = state.attempts.get(identity(payload.sourceAttemptId, "model transfer source attempt"));
		const transfer = source?.modelTransfer;
		if (
			!source ||
			!transfer ||
			transfer.status !== "requested" ||
			transfer.commandId !== identity(payload.commandId, "model transfer command")
		)
			throw new Error("Archived model transfer successor was not requested.");
		const attempt = readAttempt({
			...modelTransferSuccessorPayload(transfer, payload.dispatch),
			checkpointIds: [],
			usageReceipts: {},
		});
		if (state.attempts.has(attempt.attemptId)) throw new Error("Archived model transfer successor already exists.");
		state.attempts.set(attempt.attemptId, attempt);
		source.modelTransfer = { ...transfer, status: "successor_admitted" };
		return;
	}
	if (event.type === "attempt.leased") {
		const lease = record(payload.lease, "lease");
		const attempt = state.attempts.get(identity(lease.attemptId, "leased attempt"));
		if (attempt && payload.agentId !== undefined) attempt.agentId = identity(payload.agentId, "leased agent");
		return;
	}
	if (event.type === "attempt.checkpointed" || event.type === "attempt.checkpoint_rotated") {
		const checkpoint = record(payload.checkpoint, "checkpoint");
		const attempt = state.attempts.get(identity(checkpoint.attemptId, "checkpoint attempt"));
		if (attempt && !attempt.accounting && checkpoint.usage !== undefined) attempt.usage = usage(checkpoint.usage);
		return;
	}
	if (
		event.type !== "attempt.usage_registered" &&
		event.type !== "attempt.usage_recorded" &&
		event.type !== "attempt.usage_delivered"
	)
		return;
	const attempt = state.attempts.get(identity(payload.attemptId, "usage attempt"));
	if (!attempt) throw new Error("Archived usage names an unknown attempt.");
	if (event.type === "attempt.usage_delivered") {
		attempt.usageReceipts.delete(identity(payload.receiptId, "delivered receipt"));
		return;
	}
	if (!Number.isSafeInteger(payload.fencingToken) || Number(payload.fencingToken) < 1)
		throw new Error("Invalid archived usage generation fence.");
	const generation = {
		leaseId: identity(payload.leaseId, "usage lease"),
		fencingToken: payload.fencingToken as number,
	};
	const projected = projectAttemptUsageEvent(attempt.accounting, generation, event, usage);
	if (!projected) throw new Error("Archived usage generation is missing.");
	attempt.accounting = projected.accounting;
	attempt.usage = projected.accounting.total;
	if (projected.charge) attempt.usageReceipts.set(event.eventId, { receiptId: event.eventId, ...projected.charge });
}

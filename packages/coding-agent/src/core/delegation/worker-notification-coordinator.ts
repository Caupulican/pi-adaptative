import { harnessLog } from "../../kernel/harness-log.ts";
import { notifyActivity } from "../../kernel/observer-dispatch.ts";
import { isActiveLaneStatus, type LaneRecord, type LaneTerminalStatus } from "../autonomy/lane-tracker.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { isOwnerStoppedEnd } from "./worker-fleet-stop.ts";

const FAILED_TERMINAL_STATUSES: ReadonlySet<LaneTerminalStatus> = new Set(["failed", "timeout", "budget_exhausted"]);
/** "partial", "blocked", and "canceled" require parent review rather than counting as harness failures. */
const ATTENTION_TERMINAL_STATUSES: ReadonlySet<LaneTerminalStatus> = new Set(["partial", "blocked", "canceled"]);

/** Expiry never re-dispatches; the batch stays in `inFlight` while the delivery tail advances. */
const HANDOFF_DEADLINE_MS = 1_800_000;
const HANDOFF_RETAINED = Symbol("handoff retained");
const MAX_OBSERVED_TERMINALS = 512;

export interface WorkerTerminalHandoffRecord {
	laneId: string;
	/** The exact generation (attempt) that ended; absent only on records that predate it. */
	attemptId?: string;
	status: LaneTerminalStatus;
	completedAt?: string;
	reasonCode?: string;
	reasonDetail?: string;
	/** Goal ownership retained until delivery so a stopped goal cannot be resurrected by a late terminal. */
	goalId?: string;
	/** Runtime-only receipt. Observation consumes delivery, never mutation review. */
	observedAt?: string;
	/** Process-local foreground submission epoch captured at genuine creation via `noteAttemptOwnerEpoch`. */
	ownerEpoch?: number;
	/** Set for owner-direct bot chat turns so replies stay in that chat instead of waking the root. */
	ownerDirect?: true;
}

export interface WorkerNotificationStatus {
	active: number;
	queued: number;
	running: number;
	completedSinceFlush: number;
	failedSinceFlush: number;
	/** partial, blocked, and canceled terminals — needs parent review, not a harness failure. */
	attentionSinceFlush: number;
	terminalSinceFlush: readonly WorkerTerminalHandoffRecord[];
}

interface PendingWorkerNotification {
	key: string;
	record: WorkerTerminalHandoffRecord;
	durableNotificationId?: string;
	/** Already counted in a status event; retries must not double-count. */
	reportedInStatus?: boolean;
}

interface NotificationAlarm {
	readonly label: "Background worker retry timer" | "Background worker handoff deadline timer";
	timer?: unknown;
}

export interface WorkerNotificationCoordinatorOptions {
	/** The session's `worker-notification` port: the delivery retry backoff and the handoff observation watchdog. */
	timers: TimerPort;
	/** Bootstrap can retain notifications before the parent is ready to dispatch a wake-up. */
	isReady?(): boolean;
	onActivityChanged?(): void;
	getWorkerRecords(): readonly LaneRecord[];
	/** Bind a transient terminal to its durable notification before attempting delivery. */
	ensureDurableNotification?(record: WorkerTerminalHandoffRecord): string | undefined;
	emitStatus(status: WorkerNotificationStatus): void;
	/** Resolve durable custody before enqueueing a parent handoff. Lookup failure retains the local notification. */
	deliveryOwner?(
		record: WorkerTerminalHandoffRecord,
		notificationId: string,
	): "coordinator" | "separate" | "acknowledged";
	notify(records: readonly WorkerTerminalHandoffRecord[]): Promise<void>;
	warn(message: string): void;
	markDurableDelivered(notificationIds: readonly string[]): void;
}

type WorkerAlarmOwner = Pick<WorkerNotificationCoordinatorOptions, "timers" | "warn">;

/** Diagnostics cannot change delivery or retry outcomes. */
export function warnWorker(owner: WorkerAlarmOwner, message: string): void {
	try {
		owner.warn(message);
	} catch {
		// Warning sinks may fail during shutdown.
	}
}

/** Call only after invalidating the callback. */
export function clearWorkerTimer(owner: WorkerAlarmOwner, timer: unknown, label: string): void {
	try {
		owner.timers.clearTimeout(timer);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		warnWorker(owner, `${label} could not be cleared; its callback is inactive: ${detail}`);
	}
}

/**
 * The one identity of a worker terminal generation, shared by terminal observation and foreground
 * delivery. A record with an attempt is that attempt; a record without one keeps its legacy
 * lane/time/status/reason identity in a separate namespace, so it can never alias a known attempt.
 */
export function workerTerminalGenerationIdentity(
	record: Pick<LaneRecord, "laneId" | "status" | "completedAt" | "reasonCode" | "attemptId">,
): string {
	if (record.attemptId !== undefined) return ["attempt", record.attemptId].join("\0");
	return ["lane", record.laneId, record.completedAt ?? "", record.status, record.reasonCode ?? ""].join("\0");
}

/** Event-driven, bounded terminal outbox. Durable worker events can be replayed into it on resume. */
export class WorkerNotificationCoordinator {
	private readonly options: WorkerNotificationCoordinatorOptions;
	private readonly warn: (message: string) => void;
	private readonly pending = new Map<string, PendingWorkerNotification>();
	/** Active `notify()` batches; cleared only on settlement so stuck handoffs stay visible in `getOutstandingRecords()`. */
	private readonly inFlight = new Map<string, PendingWorkerNotification>();
	private readonly observedTerminals = new Map<string, string>();
	/** Process-local attempt owner epochs consumed once in `recordTerminal`. */
	private readonly attemptOwnerEpochs = new Map<string, number>();
	private scheduled = false;
	private disposed = false;
	private deliveryActive = false;
	private deliveryTail = Promise.resolve();
	private retryAlarm: NotificationAlarm | undefined;
	private readonly alarms = new Set<NotificationAlarm>();
	private retryCount = 0;

	constructor(options: WorkerNotificationCoordinatorOptions) {
		this.options = options;
		this.warn = warnWorker.bind(undefined, options);
	}

	/** A retained handoff is still live. A dormant bootstrap queue has no work scheduled yet. */
	get hasActivity(): boolean {
		return this.scheduled || this.retryAlarm !== undefined || this.inFlight.size !== 0;
	}

	/** Pending notifications still owned here; separate owners retain their own durable outbox custody. */
	getOutstandingRecords(): readonly WorkerTerminalHandoffRecord[] {
		return [...this.pending.values(), ...this.inFlight.values()].map((notification) => notification.record);
	}

	/** Record the foreground submission epoch for a freshly minted `attemptId` (never on replay/retry). */
	noteAttemptOwnerEpoch(attemptId: string, ownerEpoch: number): void {
		if (this.disposed) return;
		if (!this.attemptOwnerEpochs.has(attemptId)) this.attemptOwnerEpochs.set(attemptId, ownerEpoch);
	}

	recordTerminal(record: LaneRecord, durableNotificationId?: string): void {
		if (this.disposed || isActiveLaneStatus(record.status)) return;
		const key = workerTerminalGenerationIdentity(record);
		const inFlight = this.inFlight.get(key);
		if (inFlight) {
			if (durableNotificationId && !inFlight.durableNotificationId) {
				inFlight.durableNotificationId = durableNotificationId;
			}
			// Keep existing in-flight receipt so a second observation cannot enqueue a duplicate wake.
			return;
		}
		if (isOwnerStoppedEnd(record)) {
			this.settleOwnerStopped(record, key, durableNotificationId);
			return;
		}
		const observedAt = this.observedTerminals.get(key);
		if (observedAt) this.rememberObserved(key, observedAt);
		// Consume once; absent entries stay undefined (never sentinel 0).
		const pending = this.pending.get(key);
		const resolvedDurableId = durableNotificationId ?? pending?.durableNotificationId;
		const ownerEpoch =
			pending?.record.ownerEpoch ??
			(record.attemptId === undefined ? undefined : this.attemptOwnerEpochs.get(record.attemptId));
		if (record.attemptId !== undefined) this.attemptOwnerEpochs.delete(record.attemptId);
		const ownerDirect = pending?.record.ownerDirect === true || record.ownerDirect === true;
		// Re-recording the same generation while it waits for redelivery replaces its payload, not its count.
		const reportedInStatus = pending?.reportedInStatus === true;
		this.pending.set(key, {
			key,
			record: {
				laneId: record.laneId,
				...(record.attemptId ? { attemptId: record.attemptId } : {}),
				status: record.status,
				...(record.completedAt ? { completedAt: record.completedAt } : {}),
				...(record.reasonCode ? { reasonCode: record.reasonCode } : {}),
				...(record.reasonDetail ? { reasonDetail: record.reasonDetail } : {}),
				...(record.goalId ? { goalId: record.goalId } : {}),
				...(observedAt ? { observedAt } : {}),
				...(ownerEpoch !== undefined ? { ownerEpoch } : {}),
				...(ownerDirect ? { ownerDirect: true as const } : {}),
			},
			...(resolvedDurableId ? { durableNotificationId: resolvedDurableId } : {}),
			...(reportedInStatus ? { reportedInStatus } : {}),
		});
		this.schedule();
	}

	/** Owner-stopped ends settle immediately without waking the parent. */
	private settleOwnerStopped(
		record: WorkerTerminalHandoffRecord,
		key: string,
		durableNotificationId: string | undefined,
	): void {
		if (record.attemptId !== undefined) {
			this.attemptOwnerEpochs.delete(record.attemptId);
		}
		this.pending.delete(key);
		this.schedule();
		try {
			const durableId = durableNotificationId ?? this.options.ensureDurableNotification?.(record);
			if (durableId !== undefined) this.options.markDurableDelivered([durableId]);
		} catch (error) {
			this.warn(
				`Background worker stop acknowledgment failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/** Mark exact terminal generations as already exposed to the parent model. */
	observeTerminals(
		records: readonly Pick<LaneRecord, "laneId" | "status" | "completedAt" | "reasonCode" | "attemptId">[],
		observedAt = new Date().toISOString(),
	): void {
		if (this.disposed) return;
		const identities = new Set(records.map(workerTerminalGenerationIdentity));
		for (const identity of identities) this.rememberObserved(identity, observedAt);
		for (const notification of [...this.pending.values(), ...this.inFlight.values()]) {
			if (identities.has(workerTerminalGenerationIdentity(notification.record)))
				notification.record.observedAt = observedAt;
		}
	}

	private rememberObserved(identity: string, observedAt: string): void {
		this.observedTerminals.delete(identity);
		this.observedTerminals.set(identity, observedAt);
		while (this.observedTerminals.size > MAX_OBSERVED_TERMINALS) {
			const oldest = this.observedTerminals.keys().next().value;
			if (oldest === undefined) break;
			this.observedTerminals.delete(oldest);
		}
	}

	statusChanged(): void {
		this.schedule();
	}

	resumePendingDelivery(): void {
		if (this.pending.size > 0) this.schedule();
	}

	/** Callers that want to durably persist outstanding work must read getOutstandingRecords() first. */
	dispose(): void {
		this.disposed = true;
		this.scheduled = false;
		this.deliveryActive = false;
		this.retryAlarm = undefined;
		const alarms = [...this.alarms];
		this.alarms.clear();
		this.pending.clear();
		this.inFlight.clear();
		this.observedTerminals.clear();
		this.attemptOwnerEpochs.clear();
		for (const alarm of alarms) clearWorkerTimer(this.options, alarm.timer, alarm.label);
	}

	private schedule(): void {
		if (this.disposed || this.scheduled || this.options.isReady?.() === false) return;
		this.scheduled = true;
		const retryAlarm = this.retryAlarm;
		this.retryAlarm = undefined;
		this.disarmAlarm(retryAlarm);
		queueMicrotask(() => this.flush());
		notifyActivity(this.options.onActivityChanged, this.warn);
	}

	private scheduleRetry(): void {
		if (this.disposed || this.scheduled || this.retryAlarm !== undefined) return;
		const delayMs = Math.min(100 * 2 ** Math.min(this.retryCount, 5), 5_000);
		this.retryCount++;
		const alarm: NotificationAlarm = { label: "Background worker retry timer" };
		this.retryAlarm = alarm;
		const armed = this.armAlarm(alarm, delayMs, () => {
			if (this.retryAlarm !== alarm) return;
			this.retryAlarm = undefined;
			this.schedule();
		});
		if (!armed && this.retryAlarm === alarm) this.retryAlarm = undefined;
		notifyActivity(this.options.onActivityChanged, this.warn);
	}

	/** Timer adapters cannot change delivery outcomes or reject the serialized delivery tail. */
	private armAlarm(alarm: NotificationAlarm, delayMs: number, onFire: () => void): boolean {
		this.alarms.add(alarm);
		try {
			const timer = this.options.timers.setTimeout(() => {
				if (!this.alarms.delete(alarm) || this.disposed) return;
				onFire();
			}, delayMs);
			if (this.alarms.has(alarm)) {
				alarm.timer = timer;
				return true;
			}
			// An injected adapter can fire or dispose this owner before returning the handle.
			clearWorkerTimer(this.options, timer, alarm.label);
		} catch (error) {
			this.alarms.delete(alarm);
			this.warn(
				`${alarm.label} could not be armed: ${error instanceof Error ? error.message : String(error)}. Pending handoffs remain available to the next notification event or session recovery.`,
			);
		}
		return false;
	}

	private disarmAlarm(alarm: NotificationAlarm | undefined): void {
		if (!alarm || !this.alarms.delete(alarm)) return;
		clearWorkerTimer(this.options, alarm.timer, alarm.label);
	}

	/** Wait up to HANDOFF_DEADLINE_MS; on expiry keep `work` retained without re-dispatching. */
	private async waitForHandoff<T>(work: Promise<T>, laneIds: readonly string[]): Promise<T | typeof HANDOFF_RETAINED> {
		const expired = Promise.withResolvers<typeof HANDOFF_RETAINED>();
		const alarm: NotificationAlarm = { label: "Background worker handoff deadline timer" };
		this.armAlarm(alarm, HANDOFF_DEADLINE_MS, () => {
			harnessLog.warn("workers", "a worker handoff did not settle in time; it is retained and the queue continues", {
				lanes: laneIds,
				afterMs: HANDOFF_DEADLINE_MS,
			});
			this.warn(
				`Background worker handoff has not settled after ${HANDOFF_DEADLINE_MS}ms. It stays outstanding without a second delivery; later handoffs continue.`,
			);
			expired.resolve(HANDOFF_RETAINED);
		});
		try {
			return await Promise.race([work, expired.promise]);
		} finally {
			this.disarmAlarm(alarm);
		}
	}

	/** A confirmed delivery: the batch leaves the outbox and its durable receipts are acknowledged. */
	private completeDelivery(batch: readonly PendingWorkerNotification[]): void {
		// Disposal keeps durable receipts pending for the next session owner.
		if (this.disposed) return;
		for (const notification of batch) this.inFlight.delete(notification.key);
		notifyActivity(this.options.onActivityChanged, this.warn);
		this.retryCount = 0;
		harnessLog.info("workers", "worker results were handed to the parent", () => ({
			count: batch.length,
			lanes: batch.map((notification) => notification.record.laneId),
			statuses: batch.map((notification) => notification.record.status),
		}));
		const durableIds = batch.flatMap((notification) =>
			notification.durableNotificationId ? [notification.durableNotificationId] : [],
		);
		if (durableIds.length === 0) return;
		try {
			this.options.markDurableDelivered(durableIds);
		} catch (error) {
			// Delivery already succeeded; surface the ack failure without re-waking the parent.
			this.warn(
				`Background worker durable handoff acknowledgment failed after delivery: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	/** A rejected delivery returns the batch to `pending` and arms the retry backoff. */
	private failDelivery(batch: readonly PendingWorkerNotification[], error: unknown): void {
		if (this.disposed) return;
		for (const notification of batch) {
			this.inFlight.delete(notification.key);
			this.pending.set(notification.key, notification);
		}
		this.warn(`Background worker handoff failed: ${error instanceof Error ? error.message : String(error)}`);
		this.scheduleRetry();
		harnessLog.warn("workers", "a worker handoff failed; a retry is scheduled", {
			lanes: batch.map((notification) => notification.record.laneId),
		});
	}

	private flush(): void {
		this.scheduled = false;
		if (this.disposed) return;
		if (this.deliveryActive) {
			// Hold pending terminals together while the current delivery occupies the tail so concurrent completions coalesce into one batch.
			try {
				const workerRecords = this.options.getWorkerRecords();
				this.options.emitStatus({
					active: workerRecords.filter((record) => record.status === "queued" || record.status === "running")
						.length,
					queued: workerRecords.filter((record) => record.status === "queued").length,
					running: workerRecords.filter((record) => record.status === "running").length,
					completedSinceFlush: 0,
					failedSinceFlush: 0,
					attentionSinceFlush: 0,
					terminalSinceFlush: [],
				});
			} catch (error) {
				this.warn(
					`Background worker status projection failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			return;
		}
		let batch = [...this.pending.values()];
		this.pending.clear();
		// Claim before any observer can reenter recordTerminal or snapshot the outbox.
		for (const notification of batch) this.inFlight.set(notification.key, notification);
		let workerRecords: readonly LaneRecord[] = [];
		try {
			workerRecords = this.options.getWorkerRecords();
		} catch (error) {
			this.warn(
				`Background worker status projection failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (this.disposed) return;
		const queued = workerRecords.filter((record) => record.status === "queued").length;
		const running = workerRecords.filter((record) => record.status === "running").length;
		// Delivery retries the whole batch; the status event reports only terminals no earlier event counted.
		const terminalSinceFlush = batch
			.filter((notification) => !notification.reportedInStatus)
			.map((notification) => notification.record);
		for (const notification of batch) {
			if (this.disposed) return;
			if (notification.durableNotificationId) continue;
			try {
				notification.durableNotificationId = this.options.ensureDurableNotification?.(notification.record);
			} catch (error) {
				harnessLog.warn("workers", "a worker notification could not be saved", {
					lane: notification.record.laneId,
					reason: error instanceof Error ? error.message : String(error),
				});
				this.warn("Could not save an agent notification for recovery. See the log for details.");
			}
		}
		if (this.disposed) return;
		const status = {
			active: queued + running,
			queued,
			running,
			completedSinceFlush: terminalSinceFlush.filter((record) => record.status === "succeeded").length,
			failedSinceFlush: terminalSinceFlush.filter((record) => FAILED_TERMINAL_STATUSES.has(record.status)).length,
			attentionSinceFlush: terminalSinceFlush.filter((record) => ATTENTION_TERMINAL_STATUSES.has(record.status))
				.length,
			terminalSinceFlush,
		};
		try {
			this.options.emitStatus(status);
		} catch (error) {
			this.warn(
				`Background worker status observer failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (this.disposed) return;
		for (const notification of batch) notification.reportedInStatus = true;
		// A separately owned handoff must never occupy this serialized delivery tail.
		// Its native outbox stays pending until that owner confirms physical parent acceptance.
		const offered = batch.length;
		if (this.options.deliveryOwner) {
			batch = batch.filter((notification) => {
				try {
					if (!notification.durableNotificationId) throw new Error("Worker notification has no durable custody.");
					if (
						this.options.deliveryOwner!(notification.record, notification.durableNotificationId) === "coordinator"
					)
						return true;
					this.inFlight.delete(notification.key);
					return false;
				} catch (error) {
					this.inFlight.delete(notification.key);
					if (this.disposed) return false;
					this.pending.set(notification.key, notification);
					this.warn(
						`Worker notification ownership is unresolved: ${error instanceof Error ? error.message : String(error)}`,
					);
					harnessLog.warn("workers", "a worker notification's owner could not be resolved", {
						lane: notification.record.laneId,
					});
					this.scheduleRetry();
					return false;
				}
			});
		}
		if (offered > batch.length)
			harnessLog.debug("workers", "worker notifications were left for another owner", {
				count: offered - batch.length,
			});
		if (batch.length === 0) {
			notifyActivity(this.options.onActivityChanged, this.warn);
			return;
		}
		const batchRecords = batch.map((notification) => notification.record);
		this.deliveryActive = true;
		const delivery = this.deliveryTail.then(async () => {
			if (this.disposed) return;
			const notifying = this.options.notify(batchRecords);
			const outcome = await this.waitForHandoff(
				notifying,
				batchRecords.map((record) => record.laneId),
			);
			if (outcome === HANDOFF_RETAINED) {
				void notifying.then(
					() => this.completeDelivery(batch),
					(error: unknown) => this.failDelivery(batch, error),
				);
				return;
			}
			this.completeDelivery(batch);
		});
		let failed = false;
		this.deliveryTail = delivery
			.catch((error: unknown) => {
				failed = true;
				this.failDelivery(batch, error);
			})
			.finally(() => {
				this.deliveryActive = false;
				if (!this.disposed && !failed && this.pending.size > 0 && this.retryAlarm === undefined) this.schedule();
			});
	}
}

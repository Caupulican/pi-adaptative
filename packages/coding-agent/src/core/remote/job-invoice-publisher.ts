/** The original executor session publishes a later final bill without rerunning a job or rewriting its outcome. */
import { harnessLog } from "../../kernel/harness-log.ts";
import { alarmAt, type TimerPort, type WallAlarm } from "../../kernel/timer-port.ts";
import { type JobInvoiceUsage, placedJobReference } from "./job-protocol.ts";
import type { ExecutorJobRecord, JobStore, PendingJobInvoice } from "./job-store.ts";

export type JobInvoiceReader = (attemptId: string, expectedJobRef: string) => JobInvoiceUsage | undefined;

interface PublisherPorts {
	readonly sessionId: () => string;
	readonly attemptInvoice: JobInvoiceReader;
	readonly timers: TimerPort;
	readonly store: Pick<JobStore, "appendFinalInvoice">;
	readonly subscribe: (listener: (attemptId: string) => void) => () => void;
	readonly acknowledge: (references: readonly string[]) => void;
}

/**
 * Only the original session can read its attempt ledger, even if another session now owns the runner lock.
 * The executor record owns the obligation through restart. Recheck on accounting writes and retry failed
 * store writes independently of the directory watcher. The store compares the complete pending identity.
 */
export class JobInvoicePublisher {
	private readonly ports: PublisherPorts;
	private readonly pending = new Map<string, { placerId: string; jobId: string; invoice: PendingJobInvoice }>();
	private readonly dirty = new Set<string>();
	private readonly failed = new Set<string>();
	private unsubscribe?: () => void;
	private retry?: WallAlarm;
	private queued = false;
	private disposed = false;

	constructor(ports: PublisherPorts) {
		this.ports = ports;
	}

	/** A store snapshot can include multiple sessions. Keep only the minimal identity of this session's debt. */
	refresh(records: readonly ExecutorJobRecord[]): void {
		if (this.disposed) return;
		const retained = new Set<string>();
		for (const record of records) {
			const invoice = record.pendingInvoice;
			if (invoice && invoice.sessionId === this.ports.sessionId()) {
				retained.add(invoice.attemptId);
				this.track(record);
			}
		}
		for (const id of this.pending.keys()) if (!retained.has(id)) this.forget(id);
		if (!this.pending.size) this.pause();
	}

	/** A local completion need not wait for a filesystem event, which the watcher can miss. */
	track(record: ExecutorJobRecord): void {
		const { placerId, jobId, pendingInvoice: invoice } = record;
		if (this.disposed || !invoice || invoice.sessionId !== this.ports.sessionId()) return;
		const current = this.pending.get(invoice.attemptId);
		if (
			current &&
			current.placerId === placerId &&
			current.jobId === jobId &&
			current.invoice.outcomeDigest === invoice.outcomeDigest
		)
			return;
		this.pending.set(invoice.attemptId, { placerId, jobId, invoice });
		this.unsubscribe ??= this.ports.subscribe((attemptId) => this.schedule(attemptId));
		this.schedule(invoice.attemptId);
	}

	private forget(id: string): void {
		this.pending.delete(id);
		this.failed.delete(id);
		this.dirty.delete(id);
	}

	private schedule(id: string): void {
		if (this.disposed || !this.pending.has(id)) return;
		this.dirty.add(id);
		if (this.queued) return;
		this.queued = true;
		queueMicrotask(() => {
			this.queued = false;
			if (!this.disposed) this.publish();
		});
	}

	private publish(): void {
		const { sessionId, attemptInvoice, store, timers } = this.ports;
		const settled: string[] = [];
		const dirty = Array.from(this.dirty);
		this.dirty.clear();
		for (const id of dirty) {
			const current = this.pending.get(id);
			if (!current) continue;
			const { placerId, jobId, invoice } = current;
			if (invoice.sessionId !== sessionId()) {
				this.forget(id);
				continue;
			}
			const reference = placedJobReference(placerId, jobId);
			try {
				const usage = attemptInvoice(id, reference);
				if (!usage) {
					this.failed.delete(id);
					continue;
				}
				const saved = store.appendFinalInvoice(placerId, jobId, invoice, usage, timers.now());
				if (!saved) throw new Error("The pending invoice record is unavailable.");
				// Another session may have published the same proof. A different pending record never settles ours.
				if (saved.state === "terminal" && !saved.pendingInvoice && saved.invoiceRetainSince !== undefined)
					settled.push(reference);
				this.forget(id);
			} catch (error) {
				if (!this.failed.has(id))
					harnessLog.warn("link", "could not retain a final job invoice", {
						jobId,
						reason: error instanceof Error ? error.name : "unknown",
					});
				this.failed.add(id);
			}
		}
		if (!this.pending.size) this.pause();
		else if (this.failed.size && !this.retry)
			this.retry = alarmAt(timers, timers.now() + 30_000, () => {
				this.retry = undefined;
				for (const id of this.failed) this.schedule(id);
			});
		if (settled.length) this.ports.acknowledge(settled);
	}

	private pause(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.retry?.stop();
		this.retry = undefined;
	}

	dispose(): void {
		this.disposed = true;
		this.pending.clear();
		this.dirty.clear();
		this.failed.clear();
		this.pause();
	}
}

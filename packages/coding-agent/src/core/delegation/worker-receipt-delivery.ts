/** Reconcile completed worker receipts with their parent journal before acknowledging delivery. */
import { lstatSync } from "node:fs";
import type { SessionManager } from "../../kernel/session/session-manager.ts";
import type { OrchestrationEvent } from "../orchestration/contracts.ts";
import type { DurableTaskRuntime } from "../orchestration/task-runtime.ts";
import { deliverableWorkerReceipt } from "../orchestration/worker-receipt-publication.ts";
import { isMissingFileError } from "../util/atomic-file.ts";
import type { TimerPort } from "../util/timer-port.ts";
import { ReceiptDeliveryLoop } from "./receipt-delivery-loop.ts";
import { WorkerReceiptParentLedger } from "./worker-receipt-parent-ledger.ts";

/** Cold recovery and presence checks read only previously recorded orchestration stores. */
export function accessExistingWorkerStore(
	directory: () => string,
	load?: () => void,
	warn?: (message: string) => void,
): boolean {
	try {
		if (!lstatSync(directory()).isDirectory()) throw new Error("Worker orchestration storage is not a directory.");
		load?.();
		return true;
	} catch (error) {
		if (!isMissingFileError(error)) {
			warn?.(`Worker receipt recovery unavailable: ${error instanceof Error ? error.message : String(error)}`);
		}
		return false;
	}
}

interface WorkerReceiptDeliveryDeps {
	readonly runtime: Pick<DurableTaskRuntime, "getSnapshot" | "acknowledgeWorkerReceipts">;
	getSessionManager(): SessionManager;
	timers?(): TimerPort;
	subscribe(listener: (event: OrchestrationEvent) => void): () => void;
	isDisposed(): boolean;
	warn(message: string): void;
}

/** Result-owned obligations survive notification delivery, branch changes and process restart. */
export class WorkerReceiptDelivery {
	private readonly deps: WorkerReceiptDeliveryDeps;
	private readonly loop: ReceiptDeliveryLoop;
	private readonly reported = new Set<string>();
	private readonly parentLedger = new WorkerReceiptParentLedger();

	constructor(deps: WorkerReceiptDeliveryDeps) {
		this.deps = deps;
		this.loop = new ReceiptDeliveryLoop({
			subscribe: (signal) => [
				deps.subscribe((event) => {
					if (event.type === "attempt.finished" || event.type === "task.verification_finished") signal();
				}),
				deps.getSessionManager().onEntriesPersisted(signal),
			],
			isDisposed: () => deps.isDisposed(),
			timers: deps.timers,
			flush: () => {
				try {
					this.flush();
				} catch (error) {
					this.loop.retryFailure();
					throw error;
				}
			},
			warn: (message) => deps.warn(message),
			failureMessage: "Worker receipt recovery remains pending",
		});
	}

	signal(): void {
		this.loop.signal();
	}

	private flush(): void {
		if (!this.loop.active) return;
		const attemptIds = Object.keys(this.deps.runtime.getSnapshot().attempts);
		for (const attemptId of attemptIds) {
			if (!this.loop.active) return;
			const snapshot = this.deps.runtime.getSnapshot();
			const attempt = snapshot.attempts[attemptId];
			if (!attempt) continue;
			const candidate = deliverableWorkerReceipt(snapshot, attempt);
			if (!candidate) continue;
			let changed = false;
			const unsubscribe = this.deps.subscribe(() => {
				changed = true;
				this.signal();
			});
			try {
				const acknowledgement = this.parentLedger.publish(this.deps.getSessionManager(), candidate, () => {
					if (changed || !this.loop.active) throw new Error("Worker receipt admission changed.");
				});
				if (!acknowledgement || !this.loop.active) continue;
				this.deps.runtime.acknowledgeWorkerReceipts(attempt.attemptId, acknowledgement);
				this.reported.delete(attempt.attemptId);
			} catch (error) {
				this.loop.retryFailure();
				if (this.reported.has(attempt.attemptId)) continue;
				this.reported.add(attempt.attemptId);
				this.loop.warn(
					`Worker receipt ${attempt.attemptId} remains pending: ${error instanceof Error ? error.message : String(error)}`,
				);
			} finally {
				unsubscribe();
			}
		}
	}

	dispose(): void {
		this.loop.dispose();
	}
}

/** Applies a placed job's late usage and final invoice to its original attempt, with durable settlement. */

import { harnessLog } from "../../kernel/harness-log.ts";
import type { RemotePlacementSession } from "./abandoned-placements.ts";
import { digestOutcome } from "./job-protocol.ts";
import type { JobStore, PlacerJobRecord } from "./job-store.ts";

export interface PlacedJobReceiptsPorts {
	readonly session: RemotePlacementSession;
	readonly store: JobStore;
	now(): number;
	runtimeRetry<T>(run: () => T): Promise<T>;
	retry(jobId: string): void;
	settled(jobId: string): void;
}

/** Prevents overlapping charges for an outcome or final invoice within this process. */
export class PlacedJobReceipts {
	private readonly ports: PlacedJobReceiptsPorts;
	private readonly usageSent = new Set<string>();
	private readonly invoiceApplying = new Map<string, symbol>();
	constructor(ports: PlacedJobReceiptsPorts) {
		this.ports = ports;
	}

	stop(): void {
		this.usageSent.clear();
		this.invoiceApplying.clear();
	}

	/**
	 * Charges the usage of an applied job's outcome to the attempt it ran as: an outcome the executor delivered after the lane ended
	 * (at the deadline, the offline hold or a lost lease) was still run and paid for. The charge goes under that attempt's terminal
	 * report id, so the outcome applied with the end, or this job charged again after a restart, records nothing more. A record that
	 * names no attempt (an older build's, or a replayed dispatch's) is charged to the attempt its placement names, else to the lane's
	 * selected attempt (`ManagedLaneController.chargeLateReceipt`). A charge that is running, unattributed or failed is retried.
	 */
	charge(record: PlacerJobRecord): void {
		if (record.finalInvoice && record.invoiceAppliedAt === undefined) {
			this.chargeFinalInvoice(record);
			return;
		}
		const usage = record.outcome?.usage;
		if (!usage || this.usageSent.has(record.jobId)) return;
		this.usageSent.add(record.jobId);
		void this.ports
			.runtimeRetry(() =>
				this.ports.session.chargeLateReceipt({
					laneId: record.laneId,
					attemptId: record.attemptId,
					placement: record.placement,
					receipt: usage,
				}),
			)
			.then((charged) => {
				if (charged === "charged") {
					this.ports.settled(record.jobId);
					return;
				}
				this.usageSent.delete(record.jobId);
				if (charged === "unattributed")
					harnessLog.warn("placement", "a placed job's reported usage names no attempt its lane holds", {
						jobId: record.jobId,
					});
				this.ports.retry(record.jobId);
			})
			.catch((error: unknown) => {
				this.usageSent.delete(record.jobId);
				harnessLog.warn("placement", "a placed job's reported usage could not be charged on its ended lane", {
					jobId: record.jobId,
					reason: error instanceof Error ? error.name : "unknown",
				});
				this.ports.retry(record.jobId);
			});
	}

	/** Applies the immutable final invoice to the exact attempt, then records its durable settlement. */
	private chargeFinalInvoice(record: PlacerJobRecord): void {
		const invoice = record.finalInvoice;
		if (!invoice || this.invoiceApplying.has(record.jobId)) return;
		const flight = Symbol();
		this.invoiceApplying.set(record.jobId, flight);
		void this.ports
			.runtimeRetry(() => {
				if (
					!record.outcome ||
					record.outcome.usage !== undefined ||
					record.outcomeDigest !== digestOutcome(record.outcome)
				)
					throw new Error("The final invoice does not name the recorded outcome.");
				return this.ports.session.chargeLateReceipt({
					laneId: record.laneId,
					attemptId: record.attemptId,
					placement: record.placement,
					receipt: invoice,
					requireDurableMatch: true,
				});
			})
			.then((charged) => {
				if (charged !== "charged") throw new Error(`Final invoice is ${charged}.`);
				const settled = this.ports.store.updatePlaced(record.executorId, record.jobId, (current) => {
					if (current.invoiceAppliedAt !== undefined) return undefined;
					if (
						current.appliedAt === undefined ||
						current.ownerSession !== record.ownerSession ||
						current.laneId !== record.laneId ||
						current.attemptId !== record.attemptId ||
						current.outcomeDigest !== record.outcomeDigest ||
						current.finalInvoice?.costUsd !== invoice.costUsd ||
						current.finalInvoice?.meteredCostUsd !== invoice.meteredCostUsd ||
						current.finalInvoice?.totalTokens !== invoice.totalTokens
					)
						throw new Error("The placed invoice changed before settlement.");
					return { ...current, invoiceAppliedAt: this.ports.now() };
				});
				if (!settled) {
					const current = this.ports.store.placedState(record.executorId, record.jobId);
					if (current.kind !== "valid" || current.record.invoiceAppliedAt === undefined)
						throw new Error("The final invoice settlement was not recorded.");
				}
				this.ports.settled(record.jobId);
			})
			.catch((error: unknown) => {
				harnessLog.warn("placement", "a placed job's final invoice could not be settled", {
					jobId: record.jobId,
					reason: error instanceof Error ? error.message : "unknown",
				});
				this.ports.retry(record.jobId);
			})
			.finally(() => {
				if (this.invoiceApplying.get(record.jobId) === flight) this.invoiceApplying.delete(record.jobId);
			});
	}
}

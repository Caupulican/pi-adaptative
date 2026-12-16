import type { Usage } from "@caupulican/pi-ai";
import type { AgentToolResult } from "../../kernel/index.ts";
import { EMPTY_ATTEMPT_USAGE, usageDeltaFromProviderUsage } from "../orchestration/attempt-usage.ts";

type BilledUsage = ReturnType<typeof usageDeltaFromProviderUsage>;

/** One accounting path for service receipts and their later transcript projections. */
export class LaneToolUsage {
	private readonly recordUsage: ((usage: BilledUsage) => void) | undefined;
	private readonly reported = new Map<string, BilledUsage>();
	private readonly activeInvocations = new Set<string>();
	private readonly pendingFinalReceipts = new Set<string>();
	private readonly completedInvocations = new Set<string>();
	private readonly knownLocalInvocations = new Set<string>();
	private readonly unpricedInvocations = new Set<string>();
	private settledInvocations = 0;
	private readonly beginInvocation: () => void;
	private readonly closeInvocation: () => void;
	private checkpoint: (() => void) | undefined;
	private checkpointPending = false;
	private closed = false;

	constructor(recordUsage?: (usage: BilledUsage) => void, beginInvocation?: () => void, closeInvocation?: () => void) {
		this.recordUsage = recordUsage;
		this.beginInvocation = beginInvocation ?? (() => undefined);
		this.closeInvocation = closeInvocation ?? (() => undefined);
	}

	bindCheckpoint(checkpoint: () => void): void {
		if (this.checkpoint) throw new Error("Lane tool usage already has a checkpoint owner.");
		this.checkpoint = checkpoint;
	}

	assertOpen(): void {
		if (this.closed) throw new Error("Lane tool usage owner is closed.");
	}

	/** Nested execution must check before notifying observers, not only when entering the tool body. */
	assertAvailable(toolCallId: string): void {
		this.assertOpen();
		if (
			this.activeInvocations.has(toolCallId) ||
			this.pendingFinalReceipts.has(toolCallId) ||
			this.reported.has(toolCallId)
		) {
			throw new Error("Lane tool invocation identity is already active.");
		}
	}

	/** Execution may stop awaiting a tool before its service response finishes decoding. */
	async run<T extends AgentToolResult<unknown>>(
		toolCallId: string,
		invoke: () => Promise<T> | T,
		knownLocal = false,
	): Promise<T> {
		this.assertAvailable(toolCallId);
		this.beginInvocation();
		if (knownLocal) this.knownLocalInvocations.add(toolCallId);
		this.activeInvocations.add(toolCallId);
		try {
			const result = await invoke();
			this.completedInvocations.add(toolCallId);
			// A tool may declare its first receipt only in its final result. Keep that admitted
			// identity until message settlement; accounting here could replace a valid result on error.
			if (result.usage !== undefined) this.pendingFinalReceipts.add(toolCallId);
			return result;
		} finally {
			this.activeInvocations.delete(toolCallId);
			// If the lane stopped awaiting a local read, there may never be a transcript settlement.
			// A real service receipt keeps its original billing path regardless of the tool name.
			if (knownLocal && !this.pendingFinalReceipts.has(toolCallId) && !this.reported.has(toolCallId)) {
				this.settledInvocations += 1;
				this.knownLocalInvocations.delete(toolCallId);
				this.completedInvocations.delete(toolCallId);
			}
			this.finishSettlement();
		}
	}

	/** Reports are cumulative within one invocation, including billed transport retries. */
	report(toolCallId: string, usage: Usage): void {
		if (
			this.closed &&
			!this.activeInvocations.has(toolCallId) &&
			!this.pendingFinalReceipts.has(toolCallId) &&
			!this.reported.has(toolCallId)
		) {
			throw new Error("Lane tool usage owner is closed.");
		}
		const current = usageDeltaFromProviderUsage(usage);
		if (current.costUsd === 0 && !this.knownLocalInvocations.has(toolCallId))
			this.unpricedInvocations.add(toolCallId);
		else this.unpricedInvocations.delete(toolCallId);
		const previous = this.reported.get(toolCallId) ?? EMPTY_ATTEMPT_USAGE;
		const delta = { ...current };
		let changed = false;
		for (const key of Object.keys(delta) as Array<keyof BilledUsage>) {
			const next = (current[key] ?? 0) - (previous[key] ?? 0);
			if (next < 0) throw new Error("Billed tool usage cannot decrease within an invocation.");
			delta[key] = next;
			changed ||= next > 0;
		}
		if (changed) this.recordUsage?.(delta);
		this.reported.set(toolCallId, current);
		this.checkpointPending ||= changed;
		// Persist before the tool returns, archives evidence, or waits for another transport attempt.
		this.flushCheckpoint();
	}

	settle(toolCallId: string, usage?: Usage): void {
		if (usage) this.report(toolCallId, usage);
		else this.flushCheckpoint();
		if (
			this.completedInvocations.delete(toolCallId) &&
			!this.unpricedInvocations.has(toolCallId) &&
			(this.knownLocalInvocations.has(toolCallId) || this.reported.has(toolCallId))
		)
			this.settledInvocations += 1;
		this.knownLocalInvocations.delete(toolCallId);
		this.unpricedInvocations.delete(toolCallId);
		this.reported.delete(toolCallId);
		this.pendingFinalReceipts.delete(toolCallId);
		this.finishSettlement();
	}

	private flushCheckpoint(): void {
		if (!this.checkpointPending || !this.checkpoint) return;
		this.checkpoint();
		// A failed durable write remains pending even when its receipt is already charged.
		this.checkpointPending = false;
	}

	close(): void {
		this.closed = true;
		// Stop new execution immediately, but preserve billing for admitted asynchronous work.
		// A failed flush must retain both the invocation baseline and its retry-capable owner.
		this.flushCheckpoint();
		this.finishSettlement();
	}

	/** No late receipt can follow a closed, drained owner with a durable last checkpoint. */
	private finishSettlement(): void {
		if (
			!this.closed ||
			this.activeInvocations.size ||
			this.pendingFinalReceipts.size ||
			this.reported.size ||
			this.checkpointPending
		)
			return;
		this.checkpoint = undefined;
		while (this.settledInvocations > 0) {
			this.settledInvocations -= 1;
			this.closeInvocation();
		}
	}
}

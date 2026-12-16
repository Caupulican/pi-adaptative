/** Synchronous authority checks on the immutable projection protected by the event store's ordinal lock. */
import type { HostEventRuntimeTransaction } from "../events/host-event-runtime.ts";
import { assertCheckpointAdmission } from "./checkpoint-retention.ts";
import type { AppendOrchestrationEventInput, OrchestrationEvent } from "./contracts.ts";
import { applyOrchestrationEvent } from "./task-runtime-reducer.ts";
import { DurableTaskRuntimeError, type TaskRuntimeProjection } from "./task-runtime-state.ts";
import { assertWorkTreeCapacity } from "./work-tree-capacity.ts";

/** One scope per runtime. Fences may read the base projection, never the uncommitted candidate. */
export class TaskRuntimeAdmission {
	private borrowed?: TaskRuntimeProjection;
	private inHostTransaction = false;

	get snapshot(): TaskRuntimeProjection | undefined {
		return this.borrowed;
	}

	assertIndependent(): void {
		if (this.borrowed || this.inHostTransaction)
			throw new DurableTaskRuntimeError("Cannot refresh or re-enter an orchestration transaction.");
	}

	candidate(
		base: TaskRuntimeProjection,
		event: OrchestrationEvent,
		treeCeiling: (() => number) | undefined,
		assertAdmission?: (occurredAt: string) => void,
	): TaskRuntimeProjection {
		const next = applyOrchestrationEvent(base, event, "admission");
		assertWorkTreeCapacity(base, next, treeCeiling, event);
		assertCheckpointAdmission(base, next, event);
		if (assertAdmission) this.inspect(base, () => assertAdmission(event.occurredAt));
		return next;
	}

	private inspect(base: TaskRuntimeProjection, guard: () => void): void {
		if (this.borrowed) throw new DurableTaskRuntimeError("Cannot re-enter an admission check.");
		this.borrowed = base;
		try {
			guard();
		} finally {
			this.borrowed = undefined;
		}
	}

	/** Only the currently executing host operation can append. Its receipt checks get read access alone. */
	hostTransaction<T>(
		read: () => TaskRuntimeProjection,
		append: (input: AppendOrchestrationEventInput) => void,
		operation: (tx: HostEventRuntimeTransaction) => T,
	): T {
		this.assertIndependent();
		this.inHostTransaction = true;
		let active = true;
		const ensureActive = () => {
			if (!active || this.borrowed) throw new DurableTaskRuntimeError("Host event transaction capability expired.");
		};
		try {
			return operation({
				get snapshot() {
					ensureActive();
					return read();
				},
				checkAdmission: (guard) => {
					ensureActive();
					this.inspect(read(), guard);
				},
				commit: (input) => {
					ensureActive();
					append(input);
				},
			});
		} finally {
			active = false;
			this.inHostTransaction = false;
		}
	}
}

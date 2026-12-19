/** Durable admission bounds outstanding native and managed work while preserving settled history and recovery. */
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AttemptStatus } from "../src/core/orchestration/contracts.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { OrchestrationConcurrencyError } from "../src/core/orchestration/event-store-errors.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import type { AttemptRuntimeState } from "../src/core/orchestration/task-runtime-state.ts";
import {
	assertWorkTreeCapacity,
	WorkTreeCapacityError,
	workTreeHeadroom,
} from "../src/core/orchestration/work-tree-capacity.ts";
import { retainWorkerReceiptAdmission } from "../src/core/orchestration/worker-receipt-origin.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

function projection(statuses: readonly AttemptStatus[]) {
	const attempts: Record<string, AttemptRuntimeState> = {};
	for (const [index, status] of statuses.entries()) {
		const attemptId = `attempt-${index}`;
		attempts[attemptId] = {
			attemptId,
			taskId: `task-${index}`,
			status,
			checkpointIds: [],
			createdAt: "2026-12-13T12:00:00.000Z",
			updatedAt: "2026-12-13T12:00:00.000Z",
			dispatch: {
				taskId: `task-${index}`,
				profileId: "reader",
				instructions: "Read",
				resourcePointerIds: [],
				...(index % 2 ? { executionKind: "managed-process" as const, logicalLaneId: `linked-${index}` } : {}),
			},
		} satisfies AttemptRuntimeState;
	}
	return { ...emptyProjection(), attempts };
}

it("shares tree room across queued, leased, running and suspended native or managed turns", () => {
	const state = projection([
		"queued",
		"leased",
		"running",
		"suspended",
		"completed",
		"failed",
		"cancelled",
		"blocked",
		"partial",
		"expired",
	]);
	expect(workTreeHeadroom(state, 5)).toBe(1);
	expect(workTreeHeadroom(state, 4)).toBe(0);
	expect(workTreeHeadroom(state, 2)).toBe(0);
});

it("allows a replacement at capacity and after the owner reduces the limit", () => {
	const before = projection(["running", "queued"]);
	const after = projection(["cancelled", "queued", "queued"]);
	expect(() =>
		assertWorkTreeCapacity(before, after, () => 1, { type: "model_transfer.successor_admitted" }),
	).not.toThrow();
	expect(() =>
		assertWorkTreeCapacity(before, projection(["running", "queued", "queued"]), () => 1, { type: "attempt.queued" }),
	).toThrow(WorkTreeCapacityError);
});

it("leaves lifecycle settlement and a host without the policy unrestricted", () => {
	const state = projection(["queued", "running"]);
	expect(() => assertWorkTreeCapacity(state, state, () => 1, { type: "objective.paused" })).not.toThrow();
	expect(() => assertWorkTreeCapacity(projection([]), state, undefined, { type: "attempt.queued" })).not.toThrow();
});

it("refreshes the shared store before admission, refuses without partial task writes, and releases cancelled room", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-tree-capacity-"));
	const options = { orchestrationHome: ownerOrchestrationHome(home.path), sessionId: "root" };
	let ceiling = 1;
	const store = new OrchestrationEventStore(options);
	const first = new DurableTaskRuntime({ store, treeCeiling: () => ceiling });
	const second = new DurableTaskRuntime({ store: new OrchestrationEventStore(options), treeCeiling: () => ceiling });
	expect(first.workTreeHeadroom()).toBe(1);
	const objective = first.createObjective({ title: "Shared work", description: "One owning root" });
	const prepare = (runtime: DurableTaskRuntime, taskId: string) =>
		runtime.prepareTaskAttempt(
			{ taskId, objectiveId: objective.objectiveId, title: taskId, description: "Read", role: "implementer" },
			{ taskId, profileId: "reader", instructions: "Read", resourcePointerIds: [] },
		);
	const original = prepare(first, "first");
	expect(second.workTreeHeadroom()).toBe(0);
	const ordinal = store.lastCommittedOrdinal();
	expect(() => prepare(second, "second")).toThrow(WorkTreeCapacityError);
	expect(store.lastCommittedOrdinal()).toBe(ordinal);
	expect(second.getSnapshot().tasks.second).toBeUndefined();
	ceiling = 2;
	const other = prepare(second, "second");
	ceiling = 1;
	const restored = new DurableTaskRuntime({ store: new OrchestrationEventStore(options), treeCeiling: () => ceiling });
	expect(restored.workTreeHeadroom()).toBe(0);
	expect(workTreeHeadroom(restored.getSnapshot(), ceiling)).toBe(0);
	restored.cancelAttempt(original.attempt.attemptId, "owner");
	expect(() => prepare(restored, "third")).toThrow(WorkTreeCapacityError);
	restored.cancelAttempt(other.attempt.attemptId, "owner");
	expect(restored.workTreeHeadroom()).toBe(1);
	expect(prepare(restored, "third").attempt.status).toBe("queued");
});

it("does not resolve settings for unrelated events or scan attempts above their retained ceiling", () => {
	const state = projection(["queued"]);
	let reads = 0;
	const ceiling = () => {
		reads++;
		return 1024;
	};
	assertWorkTreeCapacity(state, state, ceiling, { type: "objective.paused" });
	expect(reads).toBe(0);
	const bounded = {
		...state,
		get attempts(): typeof state.attempts {
			throw new Error("Unneeded attempt scan");
		},
	};
	assertWorkTreeCapacity(state, bounded, ceiling, { type: "attempt.queued" });
	expect(reads).toBe(1);
});

it("pins the freshly synchronized pre-append projection while admitting a new task", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-tree-admission-read-"));
	const options = { orchestrationHome: ownerOrchestrationHome(home.path), sessionId: "root" };
	const store = new OrchestrationEventStore(options);
	const runtime = new DurableTaskRuntime({ store });
	const other = new DurableTaskRuntime({ store: new OrchestrationEventStore(options) });
	const objective = runtime.createObjective({ title: "Work", description: "Read" });
	const external = other.createObjective({ title: "Concurrent work", description: "Other writer" });
	const before = store.lastCommittedOrdinal();
	const origin = { sessionId: "root", leafId: "owner" };
	let checked = 0;
	retainWorkerReceiptAdmission(origin, (enqueue) => {
		checked++;
		const snapshot = runtime.getSnapshot();
		expect(snapshot.lastOrdinal).toBe(before);
		expect(snapshot.objectives[external.objectiveId]).toBeDefined();
		expect(snapshot.tasks.child).toBeUndefined();
		expect(snapshot.attempts[enqueue!.attemptId]).toBeUndefined();
		expect(enqueue?.taskId).toBe("child");
		expect(Object.isFrozen(snapshot)).toBe(true);
		expect(() => runtime.createObjective({ title: "Forbidden", description: "Reentrant write" })).toThrow(
			/re-enter|transaction/i,
		);
	});
	const prepared = runtime.prepareTaskAttempt(
		{ taskId: "child", objectiveId: objective.objectiveId, title: "Child", description: "Read", role: "implementer" },
		{ taskId: "child", profileId: "reader", instructions: "Read", resourcePointerIds: [], receiptOrigin: origin },
	);
	expect(checked).toBe(1);
	expect(prepared.attempt.status).toBe("queued");
	expect(runtime.getSnapshot().tasks.child?.attemptIds).toContain(prepared.attempt.attemptId);
	expect(store.lastCommittedOrdinal()).toBe(before + 1);
});

it("leaves no queued attempt on a failed fence and checks stale ordinals before running it", () => {
	using home = mkdtempDisposableSync(join(tmpdir(), "pi-tree-admission-refused-"));
	const options = { orchestrationHome: ownerOrchestrationHome(home.path), sessionId: "root" };
	const store = new OrchestrationEventStore(options);
	const runtime = new DurableTaskRuntime({ store });
	const other = new DurableTaskRuntime({ store: new OrchestrationEventStore(options) });
	const objective = runtime.createObjective({ title: "Work", description: "Read" });
	runtime.createTask({
		taskId: "queued",
		objectiveId: objective.objectiveId,
		title: "Queued",
		description: "Read",
		role: "implementer",
	});
	const origin = { sessionId: "root", leafId: "owner" };
	const dispatch = {
		taskId: "queued",
		profileId: "reader",
		instructions: "Read",
		resourcePointerIds: [],
		receiptOrigin: origin,
	};
	const before = store.lastCommittedOrdinal();
	let checked = 0;
	retainWorkerReceiptAdmission(origin, (enqueue) => {
		checked++;
		expect(runtime.getSnapshot().tasks.queued?.attemptIds).toEqual([]);
		expect(enqueue?.taskId).toBe("queued");
		throw new Error("receipt fence refused");
	});
	expect(() => runtime.queueAttempt("queued", dispatch)).toThrow("receipt fence refused");
	expect(checked).toBe(1);
	expect(store.lastCommittedOrdinal()).toBe(before);
	expect(runtime.getSnapshot().tasks.queued?.attemptIds).toEqual([]);
	const freshOrigin = { sessionId: "root", leafId: "fresh" };
	retainWorkerReceiptAdmission(freshOrigin, () => {
		throw new Error("fresh fence refused");
	});
	expect(() =>
		runtime.prepareTaskAttempt(
			{
				taskId: "refused",
				objectiveId: objective.objectiveId,
				title: "Refused",
				description: "Read",
				role: "implementer",
			},
			{
				taskId: "refused",
				profileId: "reader",
				instructions: "Read",
				resourcePointerIds: [],
				receiptOrigin: freshOrigin,
			},
		),
	).toThrow("fresh fence refused");
	expect(store.lastCommittedOrdinal()).toBe(before);
	expect(runtime.getSnapshot().tasks.refused).toBeUndefined();
	const added = other.createObjective({ title: "Later", description: "After refusal" });
	expect(runtime.getSnapshot().objectives[added.objectiveId]).toBeDefined();
	const current = store.lastCommittedOrdinal();
	expect(() => runtime.queueAttempt("queued", dispatch, undefined, before)).toThrow(OrchestrationConcurrencyError);
	expect(checked).toBe(1);
	expect(store.lastCommittedOrdinal()).toBe(current);
	expect(runtime.getSnapshot().tasks.queued?.attemptIds).toEqual([]);
});

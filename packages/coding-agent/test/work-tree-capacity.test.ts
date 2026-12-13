/** Durable admission bounds outstanding native and managed work while preserving settled history and recovery. */
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ownerOrchestrationHome } from "../src/core/agent-paths.ts";
import type { AttemptStatus } from "../src/core/orchestration/contracts.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { DurableTaskRuntime } from "../src/core/orchestration/task-runtime.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";
import type { AttemptRuntimeState } from "../src/core/orchestration/task-runtime-state.ts";
import {
	assertWorkTreeCapacity,
	WorkTreeCapacityError,
	workTreeHeadroom,
} from "../src/core/orchestration/work-tree-capacity.ts";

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

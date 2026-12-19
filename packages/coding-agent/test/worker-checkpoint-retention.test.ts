import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { readHistoricalWorkerAccountingState } from "../src/core/cost/worker-accounting-state.ts";
import {
	failedWorkerClaim,
	settleFailedWorkerClaim,
	workerFailureReason,
} from "../src/core/delegation/worker-failure-settlement.ts";
import { EMPTY_ATTEMPT_USAGE, projectAttemptUsage } from "../src/core/orchestration/attempt-usage.ts";
import {
	assertWorkerCheckpointRoom,
	WorkerCheckpointCapacityError,
	workerCheckpointEvent,
} from "../src/core/orchestration/checkpoint-retention.ts";
import {
	type AttemptCheckpoint,
	MAX_ORCHESTRATION_CHECKPOINTS,
	type OrchestrationEvent,
} from "../src/core/orchestration/contracts.ts";
import { OrchestrationEventStore } from "../src/core/orchestration/event-store.ts";
import { OrchestrationConcurrencyError } from "../src/core/orchestration/event-store-errors.ts";
import { readRetentionArchives, retentionArchiveDir } from "../src/core/orchestration/retention-archive.ts";
import { runRetentionPass } from "../src/core/orchestration/retention-pass.ts";
import {
	DurableTaskRuntime,
	reduceOrchestrationEvent,
	type TaskRuntimeProjection,
} from "../src/core/orchestration/task-runtime.ts";
import { projectionSerializedBytes } from "../src/core/orchestration/task-runtime-projection.ts";
import { carriedPlansFold } from "../src/core/plan/plan-carry.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";
import {
	executionContract,
	lifecycleFor,
	now,
	openWorkerLifecycle,
	ROOT_AGENT,
	sessionId,
	startWorker,
} from "./fixtures/worker-lifecycle.ts";

// Seed a valid pre-rotation snapshot without thousands of filesystem writes.
function legacySnapshot(state: TaskRuntimeProjection, pinned: boolean, count = MAX_ORCHESTRATION_CHECKPOINTS) {
	const agent = state.agents[ROOT_AGENT]!;
	const attempt = state.attempts[agent.activeAttemptId!]!;
	const checkpoints: Record<string, AttemptCheckpoint> = {};
	const checkpointIds = Array.from({ length: count }, (_, index) => {
		const id = `previous-${index}`;
		checkpoints[id] = {
			attemptId: attempt.attemptId,
			checkpointId: id,
			fencingToken: attempt.lease!.fencingToken,
			createdAt: now,
			summary: `Progress ${index}`,
			artifactIds: pinned || index === 0 ? [`file-${index}`] : [],
			evidenceIds: index === 1 ? ["observation"] : [],
			...(index === count - 1 ? {} : { usage: { ...EMPTY_ATTEMPT_USAGE, toolCalls: Math.floor(index / 512) } }),
		};
		return id;
	});
	return {
		...state,
		checkpoints,
		attempts: { ...state.attempts, [attempt.attemptId]: { ...attempt, checkpointIds } },
		agents: {
			...state.agents,
			[ROOT_AGENT]: {
				...agent,
				resumeContext: { ...agent.resumeContext, latestCheckpointId: checkpointIds.at(-1) },
			},
		},
	};
}

function withWorker(run: (input: ReturnType<typeof lifecycleFor> & { store: OrchestrationEventStore }) => void) {
	const worker = lifecycleFor(2);
	try {
		const store = new OrchestrationEventStore({
			orchestrationHome: ownerOrchestrationHome(worker.directory),
			sessionId,
			now: () => now,
		});
		run({ ...worker, store });
	} finally {
		worker.lifecycle.closeSession();
		rmSync(worker.directory, { recursive: true, force: true });
	}
}

it("recovers an already full store on the first new checkpoint, retaining evidence and the last cumulative usage", () => {
	withWorker(({ directory, store, lifecycle, handle }) => {
		const full = legacySnapshot(lifecycle.getTaskRuntimeSnapshot(), false);
		expect(store.compactIfNeeded(full.lastOrdinal, carriedPlansFold(full), undefined, true)).toBe(true);
		const resumed = openWorkerLifecycle(directory);
		try {
			const before = resumed.getTaskRuntimeSnapshot();
			expect(Object.keys(before.checkpoints)).toHaveLength(MAX_ORCHESTRATION_CHECKPOINTS);
			assertWorkerCheckpointRoom(before, 2);
			const checkpoint = resumed.checkpoint(handle, { summary: "New resume point" });
			const rotated = resumed.getTaskRuntimeSnapshot();
			const lastUsage = MAX_ORCHESTRATION_CHECKPOINTS - 2;
			const attempt = rotated.attempts[handle.attemptId]!;
			expect(attempt.checkpointIds).toEqual([
				"previous-0",
				"previous-1",
				`previous-${lastUsage}`,
				checkpoint.checkpointId,
			]);
			expect(rotated.agents[ROOT_AGENT]!.resumeContext.latestCheckpointId).toBe(checkpoint.checkpointId);
			expect(projectAttemptUsage(attempt, rotated.checkpoints)?.toolCalls).toBe(7);
			expect(Object.keys(before.checkpoints)).toHaveLength(MAX_ORCHESTRATION_CHECKPOINTS);
			const [event] = store.readAfter(before.lastOrdinal);
			expect(event!.type).toBe("attempt.checkpoint_rotated");
			expect(reduceOrchestrationEvent(before, event!)).toEqual(rotated);
			expect(reduceOrchestrationEvent(rotated, event!)).toBe(rotated);
			expect(projectionSerializedBytes(rotated)).toBe(projectionSerializedBytes(structuredClone(rotated)));
			expect(store.compactIfNeeded(rotated.lastOrdinal, carriedPlansFold(rotated), undefined, true)).toBe(true);
			const recovered = new DurableTaskRuntime({ store, now: () => Date.parse(now) }).getSnapshot();
			expect(recovered.attempts[handle.attemptId]?.checkpointIds).toEqual(attempt.checkpointIds);
			expect(readHistoricalWorkerAccountingState(store).attempts.get(handle.attemptId)?.usage?.toolCalls).toBe(7);
		} finally {
			resumed.closeSession();
		}
	});
});

it("applies legacy events without releasing progress, and keeps an independent resume pointer when another worker rotates", () => {
	withWorker(({ lifecycle, handle, store }) => {
		const other = startWorker(lifecycle, "another", 2);
		const source = legacySnapshot(lifecycle.getTaskRuntimeSnapshot(), false, MAX_ORCHESTRATION_CHECKPOINTS - 1);
		lifecycle.checkpoint(handle, { summary: "Old progress", usage: { ...EMPTY_ATTEMPT_USAGE, toolCalls: 9 } });
		const event = store.readAll().at(-1)!;
		expect(event.type).toBe("attempt.checkpointed");
		const legacy = reduceOrchestrationEvent(source, event);
		expect(Object.keys(legacy.checkpoints)).toHaveLength(MAX_ORCHESTRATION_CHECKPOINTS);
		const previous = legacy.attempts[handle.attemptId]!;
		const firstAgent = legacy.agents[ROOT_AGENT]!;
		const current = lifecycle.checkpoint(other, {
			summary: "Current",
			usage: { ...EMPTY_ATTEMPT_USAGE, toolCalls: 15 },
		});
		const interleaved: TaskRuntimeProjection = {
			...legacy,
			agents: {
				...legacy.agents,
				[ROOT_AGENT]: {
					...firstAgent,
					resumeContext: { ...firstAgent.resumeContext, latestCheckpointId: "previous-4" },
				},
			},
		};
		const next = reduceOrchestrationEvent(interleaved, {
			...store.readAll().at(-1)!,
			type: "attempt.checkpoint_rotated",
		});
		expect(next.attempts[handle.attemptId]?.checkpointIds).toEqual([
			"previous-0",
			"previous-1",
			"previous-4",
			previous.checkpointIds.at(-1),
		]);
		expect(next.agents[ROOT_AGENT]!.resumeContext.latestCheckpointId).toBe("previous-4");
		expect(next.attempts[other.attemptId]?.checkpointIds).toEqual([current.checkpointId]);
	});
});

it.each(["attempt.checkpointed", "attempt.checkpoint_rotated"] as const)(
	"replays a committed retention digest after %s",
	(type) => {
		withWorker(({ lifecycle, handle, directory }) => {
			const orchestrationHome = ownerOrchestrationHome(directory);
			let clock = Date.parse(now);
			const store = new OrchestrationEventStore({
				orchestrationHome,
				sessionId,
				now: () => new Date(clock).toISOString(),
			});
			const base = legacySnapshot(lifecycle.getTaskRuntimeSnapshot(), false, 512);
			store.compactIfNeeded(base.lastOrdinal, carriedPlansFold(base), undefined, true);
			const runtime = new DurableTaskRuntime({ store, now: () => clock });
			const before = runtime.getSnapshot();
			const events: OrchestrationEvent[] = [];
			const append = store.append.bind(store);
			vi.spyOn(store, "append").mockImplementation((input, options) => {
				const committed = append(input, options);
				events.push(committed);
				return committed;
			});
			const checkpoint = workerCheckpointEvent(
				before,
				{
					attemptId: handle.attemptId,
					fencingToken: handle.fencingToken,
					checkpointId: "saved-progress",
					createdAt: now,
					summary: "Progress before retention",
					artifactIds: [],
					evidenceIds: [],
					usage: { ...EMPTY_ATTEMPT_USAGE, toolCalls: 9 },
				},
				handle.leaseId,
			);
			// Older writers kept every checkpoint at this size. Their later archive pins the original ID list.
			store.append({ ...checkpoint, type }, { expectedLastOrdinal: before.lastOrdinal });
			runtime.cancelAttempt(handle.attemptId, "user_cancelled");
			for (const id of Object.keys(runtime.getSnapshot().notifications)) runtime.markNotificationDelivered(id);
			runtime.retireAgent(ROOT_AGENT);
			clock += 2 * 86_400_000;
			const result = runRetentionPass({
				runtime: () => runtime,
				store: () => store,
				sessionId,
				agentDir: directory,
				orchestrationHome,
				closedObjectiveDays: () => 1,
				now: () => clock,
				hasDelivered: () => true,
				currentGoalId: () => undefined,
				warn: (message) => {
					throw new Error(message);
				},
			});
			expect(result).toMatchObject({ kind: "pruned", attempts: 1 });
			const archive = readRetentionArchives(retentionArchiveDir(store.rootDir));
			expect(archive.corrupt).toEqual([]);
			expect(archive.archives[0]?.dependents.checkpointIds).toHaveLength(type === "attempt.checkpointed" ? 513 : 3);
			const prune = events.pop()!;
			expect(prune.type).toBe("retention.pruned");
			const prePrune = events.reduce((state, event) => reduceOrchestrationEvent(state, event), before);
			expect(() =>
				reduceOrchestrationEvent(prePrune, {
					...prune,
					payload: { ...prune.payload, dependentsDigest: "0".repeat(64) },
				}),
			).toThrow(/dependents digest/);
			const replayed = reduceOrchestrationEvent(prePrune, prune);
			expect(replayed).toEqual(runtime.getSnapshot());
			expect(Object.keys(replayed.checkpoints)).toHaveLength(0);
			expect(replayed.attempts[handle.attemptId]).toBeUndefined();
		});
	},
);

it("reserves the last ordinary slot for live work and refuses excess pinned evidence before another dispatch", () => {
	withWorker(({ directory, lifecycle, store, handle }) => {
		const saturated = legacySnapshot(lifecycle.getTaskRuntimeSnapshot(), true, MAX_ORCHESTRATION_CHECKPOINTS - 1);
		expect(store.compactIfNeeded(saturated.lastOrdinal, carriedPlansFold(saturated), undefined, true)).toBe(true);
		const reopened = openWorkerLifecycle(directory);
		try {
			const before = reopened.getTaskRuntimeSnapshot();
			expect(() =>
				reopened.prepare(
					{ instructions: "Second task", executionContract: executionContract(2), requiredCapabilities: [] },
					"another",
				),
			).toThrow(WorkerCheckpointCapacityError);
			expect(() => reopened.checkpoint(handle, { summary: "Additional evidence", evidenceIds: ["new"] })).toThrow(
				WorkerCheckpointCapacityError,
			);
			expect(reopened.getTaskRuntimeSnapshot()).toBe(before);
			for (const toolCalls of [20, 21]) {
				const point = reopened.checkpoint(handle, {
					summary: "Continuing",
					usage: { ...EMPTY_ATTEMPT_USAGE, toolCalls },
				});
				const after = reopened.getTaskRuntimeSnapshot();
				expect(Object.keys(after.checkpoints)).toHaveLength(MAX_ORCHESTRATION_CHECKPOINTS);
				expect(after.agents[ROOT_AGENT]?.resumeContext.latestCheckpointId).toBe(point.checkpointId);
				expect(readHistoricalWorkerAccountingState(store).attempts.get(handle.attemptId)?.usage?.toolCalls).toBe(
					toolCalls,
				);
			}
			expect(reopened.cancelFailedExecution(handle, "worker_delegation_error", "Interrupted")?.status).toBe(
				"canceled",
			);
		} finally {
			reopened.closeSession();
		}
	});
});

it("settles a real capacity refusal while another worker keeps rotating a full legacy store", () => {
	withWorker(({ directory, lifecycle, store, handle }) => {
		const other = startWorker(lifecycle, "another", 2);
		const full = legacySnapshot(lifecycle.getTaskRuntimeSnapshot(), true);
		// Only two old summaries can be replaced, one slot for each live attempt.
		for (const id of full.attempts[handle.attemptId]!.checkpointIds.slice(-2)) full.checkpoints[id]!.artifactIds = [];
		expect(store.compactIfNeeded(full.lastOrdinal, carriedPlansFold(full), undefined, true)).toBe(true);
		const reopened = openWorkerLifecycle(directory);
		try {
			const prior = projectAttemptUsage(full.attempts[handle.attemptId]!, full.checkpoints)!;
			const accounting = reopened.beginUsageAccounting(handle, prior);
			const usage = { ...prior, toolCalls: prior.toolCalls + 1, inputTokens: 5, totalTokens: 5 };
			const saved = reopened.checkpoint(handle, { summary: "Recovered progress", usage });
			const first = reopened.checkpoint(other, { summary: "Sibling progress" });
			const before = reopened.getTaskRuntimeSnapshot();
			expect(Object.keys(before.checkpoints)).toHaveLength(MAX_ORCHESTRATION_CHECKPOINTS);
			let refusal: unknown;
			try {
				reopened.checkpoint(handle, { summary: "Another pinned item", evidenceIds: ["overflow"] });
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(WorkerCheckpointCapacityError);
			expect(reopened.getTaskRuntimeSnapshot()).toBe(before);
			const ledger = { getUsage: () => usage };
			const warn = vi.fn();
			settleFailedWorkerClaim(
				reopened,
				{ ledger, flushUsage: () => accounting.record(usage, undefined, { final: true }) },
				{
					handle,
					cwd: directory,
					reasonCode: workerFailureReason(refusal, ledger.getUsage),
					claim: failedWorkerClaim(handle.taskId, handle.attemptId, refusal, [], []),
					warn,
				},
			);
			expect(warn).not.toHaveBeenCalled();
			const latest = reopened.checkpoint(other, {
				summary: "Still running",
				usage: { ...EMPTY_ATTEMPT_USAGE, toolCalls: 2 },
			});
			const recovered = new DurableTaskRuntime({ store, now: () => Date.parse(now) }).getSnapshot();
			expect(recovered.attempts[handle.attemptId]?.result).toMatchObject({
				status: "failed",
				reasonCode: "worker_checkpoint_capacity_exhausted",
				usage: { toolCalls: usage.toolCalls },
			});
			expect(recovered.checkpoints[saved.checkpointId]).toEqual(saved);
			expect(recovered.checkpoints[first.checkpointId]).toBeUndefined();
			expect(recovered.attempts[other.attemptId]).toMatchObject({
				status: "running",
				checkpointIds: [latest.checkpointId],
			});
			expect(Object.keys(recovered.checkpoints)).toHaveLength(MAX_ORCHESTRATION_CHECKPOINTS);
			expect(Object.keys(recovered.notifications)).toHaveLength(1);
			const history = readHistoricalWorkerAccountingState(store);
			const failed = history.attempts.get(handle.attemptId)!;
			expect(failed.usage).toMatchObject(usage);
			expect(failed.usageReceipts.size).toBe(1);
			expect(history.attempts.get(other.attemptId)?.usage?.toolCalls).toBe(2);
		} finally {
			reopened.closeSession();
		}
	});
});

it("reuses an earlier cumulative report when the latest checkpoint carries only pinned evidence", () => {
	withWorker(({ lifecycle }) => {
		const full = legacySnapshot(lifecycle.getTaskRuntimeSnapshot(), true);
		full.checkpoints[`previous-${MAX_ORCHESTRATION_CHECKPOINTS - 2}`].artifactIds = [];
		assertWorkerCheckpointRoom(full, 0);
		expect(() => assertWorkerCheckpointRoom(full, 1)).toThrow(WorkerCheckpointCapacityError);
	});
});

it("rejects a full pinned resume before changing the suspended agent's status", () => {
	withWorker(({ lifecycle, store, directory }) => {
		lifecycle.suspendAgent(ROOT_AGENT, ROOT_AGENT, ROOT_AGENT);
		const full = legacySnapshot(lifecycle.getTaskRuntimeSnapshot(), true);
		store.compactIfNeeded(full.lastOrdinal, carriedPlansFold(full), undefined, true);
		const reopened = openWorkerLifecycle(directory);
		try {
			const before = reopened.getTaskRuntimeSnapshot();
			expect(() => reopened.resumeAgent(ROOT_AGENT, ROOT_AGENT, 60_000)).toThrow(WorkerCheckpointCapacityError);
			expect(reopened.getTaskRuntimeSnapshot()).toBe(before);
			expect(before.agents[ROOT_AGENT]?.status).toBe("suspended");
		} finally {
			reopened.closeSession();
		}
	});
});

it.each(["progress", "resume", "unrelated"])("rechecks authority and progress after a concurrent %s event", (kind) => {
	withWorker(({ lifecycle, store, handle }) => {
		const runtime = new DurableTaskRuntime({ store, now: () => Date.parse(now) });
		const append = store.append.bind(store);
		vi.spyOn(store, "append").mockImplementationOnce((input, options) => {
			if (kind === "resume") {
				lifecycle.suspendAgent(ROOT_AGENT, ROOT_AGENT, ROOT_AGENT);
				lifecycle.resumeAgent(ROOT_AGENT, ROOT_AGENT, 60_000);
			} else if (kind === "progress")
				lifecycle.checkpoint(handle, {
					summary: "Concurrent report",
					usage: { ...EMPTY_ATTEMPT_USAGE, toolCalls: 10 },
				});
			else lifecycle.ledger.runtime.createObjective({ title: "Unrelated", description: "Different work" });
			return append(input, options);
		});
		const save = () =>
			runtime.checkpointAttempt({
				attemptId: handle.attemptId,
				leaseId: handle.leaseId,
				fencingToken: handle.fencingToken,
				summary: "Earlier report",
				usage: { ...EMPTY_ATTEMPT_USAGE, toolCalls: 1 },
			});
		if (kind === "progress") expect(save).toThrow(OrchestrationConcurrencyError);
		else if (kind === "resume") expect(save).toThrow(/fencing token is stale/);
		else save();
		expect(Object.values(runtime.getSnapshot().checkpoints).map((c) => c.usage?.toolCalls)).toEqual(
			kind === "resume" ? [] : [kind === "progress" ? 10 : 1],
		);
	});
});

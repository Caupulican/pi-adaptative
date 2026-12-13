/** Linked leadership advances by durable turn identities, including recovery inside a batch of helpers. */
import { expect, it } from "vitest";
import { leadRequestFrom, narrowEnvelope, rootLeaderEnvelope } from "../src/core/delegation/leader-delegation.ts";
import type { DelegationRecord } from "../src/core/delegation/leader-delegation-ledger.ts";
import { nextLinkedStep, sameLinkedGoal } from "../src/core/delegation/linked-leader.ts";
import {
	MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH,
	ORCHESTRATION_SCHEMA_VERSION,
} from "../src/core/orchestration/contracts.ts";
import type { LeaderAction } from "../src/core/orchestration/leader-action.ts";
import {
	LINKED_WORKER_RESULT_ORIGIN,
	REMOTE_HELPER_PROFILE,
	REMOTE_LEADER_PROFILE,
	remoteJobAuthorization,
} from "../src/core/orchestration/linked-placement.ts";
import type { AttemptRuntimeState } from "../src/core/orchestration/task-runtime-state.ts";

const session = "hub-session";
const machineId = "machine-one";
const leader = "reader";
const objectiveId = "delegation-test";
const at = "2026-12-13T12:00:00.000Z";
const batch = { action: "delegate", tasks: ["Read the limit", "Read the backoff"] } satisfies LeaderAction;

function goal(budgetUsd?: number): DelegationRecord {
	const lead = leadRequestFrom({
		agentId: leader,
		goal: "Read the retry policy",
		constraints: ["Report only facts"],
		budgetUsd,
	});
	const { envelope, clipped } = narrowEnvelope(rootLeaderEnvelope(2), {
		lead,
		leaderCanWrite: true,
		appointedBy: "owner",
		hop: { machineId, objectiveId, leader },
		nowMs: Date.parse(at),
	});
	return {
		objectiveId,
		title: lead.goal,
		objectiveStatus: "active",
		state: "running",
		filedByObjective: true,
		updates: [],
		askedAt: [],
		outcomeDeliveredToParent: false,
		charter: { v: 1, leader, appointedBy: "owner", lead, envelope, clipped, createdAt: at },
	};
}

function placement(record: DelegationRecord, turns: AttemptRuntimeState[]) {
	const step = nextLinkedStep(record, turns, session);
	if (step.kind !== "place") throw new Error(`Expected a turn, got ${step.kind}`);
	return step;
}

function completed(step: ReturnType<typeof placement>, id: string, action?: LeaderAction): AttemptRuntimeState {
	const attemptId = `attempt-${id}`;
	const taskId = `task-${id}`;
	return {
		taskId,
		attemptId,
		createdAt: at,
		updatedAt: at,
		status: "completed",
		checkpointIds: [],
		dispatch: {
			taskId,
			profileId: step.role === "leader" ? REMOTE_LEADER_PROFILE : REMOTE_HELPER_PROFILE,
			provider: "link",
			executionKind: "managed-process",
			logicalLaneId: id,
			authorizationId: remoteJobAuthorization(machineId),
			instructions: step.instructions,
			turnOrigin: LINKED_WORKER_RESULT_ORIGIN,
			placement: { idempotencyKey: step.key },
			resourcePointerIds: [],
		},
		result: {
			schemaVersion: ORCHESTRATION_SCHEMA_VERSION,
			resultId: `result-${id}`,
			objectiveId,
			taskId,
			attemptId,
			leaseId: "lease",
			fencingToken: 1,
			status: "completed",
			reasonCode: "completed",
			summary: `Result from ${id}`,
			artifacts: [],
			evidence: [],
			errors: [],
			usage: { wallClockMs: 1, toolCalls: 0 },
			leaderAction: action,
			createdAt: at,
		},
	};
}

it("recovers only missing slots, joins out of order and cannot execute an action from a helper", () => {
	const record = goal();
	const first = completed(placement(record, []), "first", batch);
	const firstRead = placement(record, [first]);
	const a = completed(firstRead, "limit", { action: "ask_root", question: "Do not execute this" });
	const running = { ...a, status: "running" as const, result: undefined };
	const secondRead = placement(record, [first, running]);
	expect(secondRead.instructions).toContain(batch.tasks[1]);
	expect(secondRead.key).not.toBe(firstRead.key);
	const b = completed(secondRead, "backoff");
	expect(placement(record, [b, first]).key).toBe(firstRead.key);
	expect(nextLinkedStep(record, [running, b, first], session)).toEqual({ kind: "wait" });
	const final = placement(record, [b, first, a]);
	expect(final.role).toBe("leader");
	expect(final.key).toBe(placement(record, [first, a, b]).key);
	expect(final.instructions).toContain("Result from limit");
	expect(final.instructions).toContain("Result from backoff");
	expect(nextLinkedStep(record, [first, completed(final, "last"), b, a], session)).toEqual({ kind: "settle" });
});

it("serializes helpers under a finite budget", () => {
	const record = goal(0.1);
	const first = completed(placement(record, []), "first", batch);
	const a = completed(placement(record, [first]), "limit");
	expect(nextLinkedStep(record, [first, { ...a, status: "queued", result: undefined }], session)).toEqual({
		kind: "wait",
	});
	expect(placement(record, [first, a]).instructions).toContain(batch.tasks[1]);
});

it("keeps a question pending until a new owner generation supersedes it", () => {
	const record = goal();
	const step = placement(record, []);
	const first = completed(step, "question", { action: "ask_root", question: "Which limit?" });
	expect(nextLinkedStep(record, [first], session)).toEqual({ kind: "ask", question: "Which limit?", key: step.key });
	for (const updated of [
		{ ...record, updates: ["Read retries"] },
		{ ...record, lastResumeId: "resume-1" },
	]) {
		expect(sameLinkedGoal(record, updated)).toBe(false);
		expect(placement(updated, [first]).key).not.toBe(step.key);
		expect(nextLinkedStep(updated, [{ ...first, status: "running", result: undefined }], session)).toEqual({
			kind: "wait",
		});
	}
	expect(nextLinkedStep({ ...record, state: "paused" }, [first], session)).toEqual({ kind: "wait" });
	expect(nextLinkedStep(record, [{ ...first, status: "failed" }], session)).toEqual({ kind: "settle" });
});

it("rejects unbound and ambiguous turns even when their text requests a valid action", () => {
	const record = goal();
	const first = completed(placement(record, []), "question", batch);
	for (const dispatch of [
		{ ...first.dispatch, turnOrigin: undefined },
		{ ...first.dispatch, authorizationId: remoteJobAuthorization("other") },
		{ ...first.dispatch, profileId: "unrelated" },
		{ ...first.dispatch, placement: undefined },
	])
		expect(nextLinkedStep(record, [{ ...first, dispatch }], session).kind).toBe("refuse");
	expect(nextLinkedStep(record, [first, first], session).kind).toBe("refuse");
});

it("keeps mandatory answers intact in the byte budget and bounds only earlier evidence", () => {
	const record = goal();
	const first = completed(placement(record, []), "question", { action: "ask_root", question: "Which limit?" });
	first.result!.summary = "💡".repeat(4000);
	const updated = { ...record, updates: ["Keep the retry count", "é".repeat(2000)] };
	const next = placement(updated, [first]);
	expect(next.instructions).toContain(updated.updates[1]);
	expect(next.instructions).toContain("…");
	expect(next.instructions).not.toContain("�");
	expect(Buffer.byteLength(next.instructions)).toBeLessThanOrEqual(
		MAX_ORCHESTRATION_DISPATCH_INSTRUCTIONS_LENGTH - 2048,
	);
	expect(nextLinkedStep({ ...record, updates: Array(4).fill("本".repeat(2000)) }, [first], session).kind).toBe(
		"refuse",
	);
});

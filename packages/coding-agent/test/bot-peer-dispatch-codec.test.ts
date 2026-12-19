import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WorkerLifecycle } from "../src/core/delegation/worker-lifecycle.ts";
import { dispatchFromValue, prepareDispatch } from "../src/core/orchestration/task-runtime-codecs.ts";
import { createWorkerExecutionContract } from "../src/core/orchestration/worker-execution-contract.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

const identity = { sender: "leader", recipient: "specialist" };
const base = {
	taskId: "task",
	profileId: "worker",
	instructions: "check queue",
	resourcePointerIds: [],
	controlMessageId: "message",
	senderAgentId: "sender-runtime",
};
const first = {
	senderAgentId: "sender-runtime",
	threadId: "team:room",
	expectReply: true,
	replayKey: "call",
	botPeer: identity,
};
const control = { botPeer: identity, threadId: "team:room", expectReply: true as const, replyToMessageId: "request" };

it("round-trips first-contact and reused-worker peer identity while retaining legacy records", () => {
	const initial = { ...base, initialPeer: first };
	const reused = { ...base, botControl: control };
	expect(dispatchFromValue(prepareDispatch(initial, "dispatch").payload, "dispatch").initialPeer).toEqual(first);
	expect(dispatchFromValue(prepareDispatch(reused, "dispatch").payload, "dispatch").botControl).toEqual(control);
	expect(dispatchFromValue(base, "dispatch").botControl).toBeUndefined();
	const { botPeer: _peer, ...legacyFirst } = first;
	expect(dispatchFromValue({ ...base, initialPeer: legacyFirst }, "dispatch").initialPeer).toEqual(legacyFirst);
});

it("rejects malformed peer metadata, incompatible dispatches, and invalid mailbox correlation", () => {
	for (const invalid of [
		{ ...base, initialPeer: { ...first, botPeer: { ...identity, extra: true } } },
		{ ...base, initialPeer: { ...first, botPeer: { sender: "", recipient: "specialist" } } },
		{ ...base, botControl: { ...control, botPeer: { sender: "leader" } } },
		{ ...base, botControl: { ...control, extra: true } },
		{ ...base, botControl: { ...control, expectReply: false } },
		{ ...base, botControl: { ...control, threadId: " " } },
		{ ...base, botControl: { ...control, replyToMessageId: "x".repeat(513) } },
		{ ...base, controlMessageId: undefined, botControl: control },
		{ ...base, senderAgentId: undefined, botControl: control },
		{ ...base, ownerDirect: true, botControl: control },
		{ ...base, executionKind: "managed-process", botControl: control },
		{ ...base, initialPeer: first, botControl: control },
	])
		expect(() => dispatchFromValue(invalid, "dispatch")).toThrow();
});

it("persists the peer envelope on a reused turn and rejects changed replay evidence", () => {
	const directory = mkdtempSync(join(tmpdir(), "pi-peer-turn-"));
	try {
		const now = "2026-11-12T00:00:00.000Z";
		const sessionId = "peer-session";
		const config = { orchestrationHome: ownerOrchestrationHome(directory), sessionId, now: () => Date.parse(now) };
		const lifecycle = new WorkerLifecycle(config);
		const profile = {
			schemaVersion: 1 as const,
			profileId: "peer-fixture",
			description: "Peer fixture",
			role: "explorer" as const,
			modelPolicy: {
				mode: "fixed" as const,
				candidates: [{ provider: "fixture", modelId: "model", thinkingLevel: "off" as const }],
			},
			capabilityCeiling: [],
			toolNames: [],
			resourceProfileNames: [],
			dispatchProfileIds: [],
			budget: { maxAttempts: 2 },
			maxConcurrent: 1,
			leaseTtlMs: 60_000,
			requireIndependentVerification: false,
			createdAt: now,
			updatedAt: now,
		};
		const executionContract = createWorkerExecutionContract({
			worker: {
				profile,
				modelBinding: { provider: "fixture", modelId: "model", thinkingLevel: "off" },
				authority: {
					cwd: "/workspace",
					capabilities: [],
					toolNames: [],
					readPaths: ["/workspace"],
					writePaths: [],
					deniedPaths: [],
					budget: { maxAttempts: 2 },
				},
				resourcePointers: [],
			},
		});
		const agentId = "peer-worker";
		lifecycle.ensureAgent({
			agentId,
			role: "explorer",
			resumeContext: { provider: "pi", sessionId, cwd: "/workspace", resourceProfileNames: [], contextPointers: [] },
		});
		lifecycle.prepare({ instructions: "Initial task", executionContract, requiredCapabilities: [] }, agentId);
		const firstAttempt = lifecycle.getActiveAttempt(agentId)!;
		const objectiveId = lifecycle.getTaskRuntimeSnapshot().tasks[agentId]!.task.objectiveId;
		lifecycle.bindGrant(firstAttempt.attemptId, {
			schemaVersion: 1,
			grantId: "grant",
			objectiveId,
			taskId: agentId,
			attemptId: firstAttempt.attemptId,
			subjectId: agentId,
			role: "explorer",
			capabilities: [],
			allowedTools: [],
			resources: [],
			readPaths: [],
			writePaths: [],
			deniedPaths: [],
			budget: { maxAttempts: 2 },
			policyVersion: "fixture",
			decisionTrace: [],
			issuedAt: now,
		});
		lifecycle.startAgent(agentId, agentId, 60_000);
		const running = lifecycle.getActiveAttempt(agentId)!;
		lifecycle.finish(
			{
				schemaVersion: 1,
				resultId: "done",
				objectiveId,
				taskId: agentId,
				attemptId: running.attemptId,
				leaseId: running.lease!.leaseId,
				fencingToken: running.lease!.fencingToken,
				status: "failed",
				reasonCode: "fixture",
				summary: "done",
				artifacts: [],
				evidence: [],
				errors: [],
				usage: { wallClockMs: 1, toolCalls: 0 },
				createdAt: now,
			},
			{ notify: false },
		);
		const turn = {
			agentId,
			instructions: "check queue",
			controlMessageId: "message",
			senderAgentId: "sender-runtime",
			botControl: control,
		};
		const created = lifecycle.prepareAgentTurn(turn);
		expect(created.attempt.dispatch.botControl).toEqual(control);
		const reopened = new WorkerLifecycle(config);
		expect(reopened.prepareAgentTurn(turn).created).toBe(false);
		expect(() =>
			reopened.prepareAgentTurn({ ...turn, botControl: { ...control, botPeer: { ...identity, sender: "other" } } }),
		).toThrow(/conflicting dispatch evidence/u);
		expect(() => reopened.prepareAgentTurn({ ...turn, senderAgentId: "other-runtime" })).toThrow(
			/conflicting dispatch evidence/u,
		);
		expect(() => reopened.prepareAgentTurn({ ...turn, botControl: undefined })).toThrow(
			/conflicting dispatch evidence/u,
		);
		const taskId = created.attempt.taskId;
		const taskObjective = reopened.getTask(taskId)!.task.objectiveId;
		reopened.bindGrant(created.attempt.attemptId, {
			schemaVersion: 1,
			grantId: "turn-grant",
			objectiveId: taskObjective,
			taskId,
			attemptId: created.attempt.attemptId,
			subjectId: agentId,
			role: "explorer",
			capabilities: [],
			allowedTools: [],
			resources: [],
			readPaths: [],
			writePaths: [],
			deniedPaths: [],
			budget: { maxAttempts: 2 },
			policyVersion: "fixture",
			decisionTrace: [],
			issuedAt: now,
		});
		reopened.startAgent(taskId, agentId, 60_000);
		const runningTurn = reopened.getActiveAttempt(taskId)!;
		reopened.finish(
			{
				schemaVersion: 1,
				resultId: "turn-done",
				objectiveId: taskObjective,
				taskId,
				attemptId: runningTurn.attemptId,
				leaseId: runningTurn.lease!.leaseId,
				fencingToken: runningTurn.lease!.fencingToken,
				status: "failed",
				reasonCode: "fixture",
				summary: "done",
				artifacts: [],
				evidence: [],
				errors: [],
				usage: { wallClockMs: 1, toolCalls: 0 },
				createdAt: now,
			},
			{ notify: false },
		);
		const next = reopened.prepareAgentTurn({ agentId, instructions: "Next task", controlMessageId: "next" });
		expect(next.attempt.dispatch.botControl).toBeUndefined();
		expect(next.attempt.dispatch.senderAgentId).toBeUndefined();
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

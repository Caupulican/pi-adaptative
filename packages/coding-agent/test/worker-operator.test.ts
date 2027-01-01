import { expect, it, vi } from "vitest";
import {
	controlOperatorWorker,
	inspectOperatorWorker,
	type WorkerOperatorPort,
	type WorkerOperatorTarget,
	workerOperatorActions,
} from "../src/core/delegation/worker-operator.ts";
import type { LiveWorkerLaneRecord } from "../src/core/delegation/worker-queue-view.ts";
import type { TaskRuntimeProjection } from "../src/core/orchestration/task-runtime.ts";
import { emptyProjection } from "../src/core/orchestration/task-runtime-projection.ts";

const target: WorkerOperatorTarget = {
	sessionId: "owner",
	taskId: "task",
	agentId: "worker",
	attemptId: "attempt",
};

function fixture() {
	type Workers = WorkerOperatorPort["workers"];
	const snapshot = {
		...emptyProjection(),
		agents: { worker: { agentId: "worker", status: "registered", activeAttemptId: "attempt" } },
		tasks: { task: { task: { title: "Inspect parser" }, attemptIds: ["attempt"] } },
		attempts: {
			attempt: {
				attemptId: "attempt",
				taskId: "task",
				agentId: "worker",
				status: "running",
				dispatch: {
					executionContract: {
						worker: {
							modelBinding: { provider: "fixture", modelId: "worker" },
							authority: { cwd: "/project", readPaths: ["/project"], writePaths: [], toolNames: ["read"] },
						},
					},
				},
			},
		},
	} as unknown as TaskRuntimeProjection;
	const workers = {
		getTaskRuntimeSnapshot: () => snapshot,
		getLaneRecords: (): LiveWorkerLaneRecord[] => [
			{
				laneId: "task",
				attemptId: "attempt",
				type: "worker",
				status: "running",
				isolation: "worktree",
				costUsd: 0.1,
			},
		],
		readWorkerAgentTranscript: vi.fn<Workers["readWorkerAgentTranscript"]>(() => ({
			agentId: "worker",
			cursor: 0,
			messages: [],
			resumeCursor: 0,
			omittedMessages: 0,
			serializedBytes: 2,
		})),
		followUpSessionRootWorkerAgent: vi.fn<Workers["followUpSessionRootWorkerAgent"]>(() => ({
			started: false,
			steering: true,
			messageId: "message",
		})),
		interruptWorkerAgent: vi.fn<Workers["interruptWorkerAgent"]>(() => ({ interrupted: true, mode: "suspend" })),
		resumeWorkerAgent: vi.fn<Workers["resumeWorkerAgent"]>(() => ({
			started: false,
			skipReason: "agent_not_suspended",
		})),
	};
	const port = { getSessionId: () => "owner", isDisposed: () => false, workers } satisfies WorkerOperatorPort;
	return { snapshot, workers, port };
}

it("inspects only the selected generation with bounded transcript reads and live isolation evidence", () => {
	const { port, workers } = fixture();
	const inspection = inspectOperatorWorker(port, target, 12);
	expect(workers.readWorkerAgentTranscript).toHaveBeenCalledWith("worker", {
		cursor: 12,
		maxMessages: 32,
		maxBytes: 48 * 1024,
	});
	expect(inspection).toMatchObject({
		cwd: "/project",
		isolation: "worktree",
		toolNames: ["read"],
		node: { modelRef: "fixture/worker", costUsd: 0.1 },
	});
});

it.each(["sessionId", "taskId", "agentId", "attemptId"] as const)(
	"refuses a stale %s before any control or transcript access",
	(field) => {
		const { port, workers } = fixture();
		const stale = { ...target, [field]: "replaced" };
		expect(() => controlOperatorWorker(port, stale, { action: "steer", message: "Check cancellation" })).toThrow();
		expect(() => inspectOperatorWorker(port, stale)).toThrow();
		expect(workers.followUpSessionRootWorkerAgent).not.toHaveBeenCalled();
		expect(workers.readWorkerAgentTranscript).not.toHaveBeenCalled();
	},
);

it("refuses an old task when its persistent worker now owns a newer attempt", () => {
	const { port, snapshot, workers } = fixture();
	Object.assign(snapshot.attempts, {
		successor: { ...snapshot.attempts.attempt!, attemptId: "successor", taskId: "next" },
	});
	Object.assign(snapshot.agents.worker!, { activeAttemptId: "successor" });
	expect(() => controlOperatorWorker(port, target, { action: "interrupt", force: true })).toThrow(
		"assignment changed",
	);
	expect(workers.interruptWorkerAgent).not.toHaveBeenCalled();
});

it("rejects a replay after the task was retried on a different agent", () => {
	const { port, snapshot, workers } = fixture();
	const first = snapshot.attempts.attempt!;
	first.status = "failed";
	delete snapshot.agents.worker!.activeAttemptId;
	Object.assign(snapshot.attempts, { retry: { ...first, status: "running", attemptId: "retry", agentId: "other" } });
	snapshot.tasks.task!.attemptIds = ["attempt", "retry"];
	expect(() => controlOperatorWorker(port, target, { action: "resume" })).toThrow("assignment changed");
	expect(() => inspectOperatorWorker(port, target)).toThrow("assignment changed");
	expect(workers.resumeWorkerAgent).not.toHaveBeenCalled();
	expect(workers.readWorkerAgentTranscript).not.toHaveBeenCalled();
});

it("keeps a managed lane with the same logical name outside native worker controls", () => {
	const { port, snapshot, workers } = fixture();
	const attempt = snapshot.attempts.attempt!;
	delete attempt.agentId;
	attempt.dispatch.logicalLaneId = target.agentId;
	attempt.dispatch.executionKind = "managed-process";
	expect(() => inspectOperatorWorker(port, target)).toThrow("assignment changed");
	expect(() => controlOperatorWorker(port, target, { action: "interrupt" })).toThrow("assignment changed");
	expect(workers.interruptWorkerAgent).not.toHaveBeenCalled();
	expect(workers.readWorkerAgentTranscript).not.toHaveBeenCalled();
});

it("inspects an intended queued native agent without displaying the preceding attempt's changes", () => {
	const { port, snapshot, workers } = fixture();
	const attempt = snapshot.attempts.attempt!;
	delete attempt.agentId;
	delete snapshot.agents.worker!.activeAttemptId;
	attempt.status = "queued";
	attempt.dispatch.logicalLaneId = target.agentId;
	workers.getLaneRecords = () => [
		{ laneId: "task", attemptId: "old", type: "worker", status: "failed", isolation: "worktree" },
		{ laneId: "task", attemptId: target.attemptId, type: "worker", status: "queued", waitReason: "capacity" },
	];
	const outcome = { attempts: [{ attemptId: "old" }], changedFiles: ["prior.ts"] };
	Object.assign(snapshot.tasks.task!, { outcome });
	expect(inspectOperatorWorker(port, target)).toMatchObject({
		node: { target, status: "queued", waitReason: "capacity" },
		changedFiles: [],
		isolation: "unknown",
	});
	attempt.status = "completed";
	Object.assign(outcome, { attempts: [{ attemptId: target.attemptId }], changedFiles: ["current.ts"] });
	expect(inspectOperatorWorker(port, target).changedFiles).toEqual(["current.ts"]);
	outcome.attempts.push({ attemptId: "different" });
	expect(inspectOperatorWorker(port, target).changedFiles).toEqual([]);
});

it("keeps idle-worker follow-ups on the parent handoff path without inheriting a foreground sender", () => {
	const { port, snapshot, workers } = fixture();
	snapshot.attempts.attempt!.status = "completed";
	delete snapshot.agents.worker!.activeAttemptId;
	workers.followUpSessionRootWorkerAgent.mockReturnValue({ started: true, steering: false, messageId: "new" });
	expect(controlOperatorWorker(port, target, { action: "steer", message: "Continue" }).accepted).toBe(true);
	expect(workers.followUpSessionRootWorkerAgent).toHaveBeenCalledWith("worker", "Continue", { agentWords: {} });
});

it("rejects a surviving attempt after its agent registration disappears", () => {
	const { port, snapshot, workers } = fixture();
	workers.getTaskRuntimeSnapshot = () => ({ ...snapshot, agents: {} });
	expect(() => inspectOperatorWorker(port, target)).toThrow("assignment changed");
	expect(workers.readWorkerAgentTranscript).not.toHaveBeenCalled();
});

it("keeps queued workers messageable without advertising or dispatching an unsupported interrupt", () => {
	const { port, snapshot, workers } = fixture();
	snapshot.attempts.attempt!.status = "queued";
	expect(workerOperatorActions({ status: "queued", agentStatus: "registered" })).toEqual(["steer"]);
	expect(controlOperatorWorker(port, target, { action: "interrupt" }).accepted).toBe(false);
	expect(workers.interruptWorkerAgent).not.toHaveBeenCalled();
	expect(controlOperatorWorker(port, target, { action: "steer", message: "Use the recorded scope" }).accepted).toBe(
		true,
	);
	expect(workers.followUpSessionRootWorkerAgent).toHaveBeenCalledWith("worker", "Use the recorded scope", {
		agentWords: {},
	});
});

it("offers suspended workers resume without offering a message that their control owner would refuse", () => {
	const { port, snapshot, workers } = fixture();
	snapshot.attempts.attempt!.status = "suspended";
	expect(workerOperatorActions({ status: "suspended", agentStatus: "suspended" })).toEqual(["resume"]);
	expect(controlOperatorWorker(port, target, { action: "steer", message: "Continue" }).accepted).toBe(false);
	expect(workers.followUpSessionRootWorkerAgent).not.toHaveBeenCalled();
});

it("uses the existing root message and interrupt controls and preserves their refusals", () => {
	const { port, workers } = fixture();
	expect(controlOperatorWorker(port, target, { action: "steer", message: "Check cancellation" })).toEqual({
		accepted: true,
		reason: undefined,
		record: undefined,
	});
	expect(workers.followUpSessionRootWorkerAgent).toHaveBeenCalledWith("worker", "Check cancellation", {
		agentWords: {},
	});
	expect(controlOperatorWorker(port, target, { action: "interrupt", force: true })).toEqual({
		accepted: true,
		reason: undefined,
	});
	expect(workers.interruptWorkerAgent).toHaveBeenCalledWith("worker", undefined, { action: "interrupt", force: true });
	expect(controlOperatorWorker(port, target, { action: "resume" })).toMatchObject({
		accepted: false,
		reason: "The worker cannot accept this command in its current state.",
	});
	expect(workers.resumeWorkerAgent).not.toHaveBeenCalled();
});

it("blocks disposed sessions and retired workers without dispatching commands", () => {
	const { port, snapshot, workers } = fixture();
	expect(() => controlOperatorWorker({ ...port, isDisposed: () => true }, target, { action: "resume" })).toThrow(
		"closed session",
	);
	Object.assign(snapshot.agents.worker!, { status: "retired" });
	expect(() => controlOperatorWorker(port, target, { action: "resume" })).toThrow("assignment changed");
	expect(workers.resumeWorkerAgent).not.toHaveBeenCalled();
});

it("distinguishes refused commands from an admitted resume still waiting for capacity", () => {
	const { port, snapshot, workers } = fixture();
	expect(() => controlOperatorWorker(port, target, { action: "steer", message: "  " })).toThrow("empty");
	expect(workers.followUpSessionRootWorkerAgent).not.toHaveBeenCalled();
	workers.followUpSessionRootWorkerAgent.mockReturnValueOnce({
		started: false,
		steering: false,
		messageId: "message",
		skipReason: "control_unavailable",
	});
	expect(controlOperatorWorker(port, target, { action: "steer", message: "Inspect inputs" })).toMatchObject({
		accepted: false,
		reason: "control_unavailable",
	});
	workers.interruptWorkerAgent.mockReturnValueOnce({ interrupted: false, reason: "agent_not_running" });
	expect(controlOperatorWorker(port, target, { action: "interrupt" })).toMatchObject({
		accepted: false,
		reason: "agent_not_running",
	});
	snapshot.attempts.attempt!.status = "suspended";
	workers.resumeWorkerAgent.mockReturnValueOnce({ started: true, waitReason: "capacity" });
	expect(controlOperatorWorker(port, target, { action: "resume" })).toMatchObject({
		accepted: true,
		reason: "capacity",
	});
	expect(workers.resumeWorkerAgent).toHaveBeenCalledWith(target.agentId);
});

it("rechecks the assignment after reading a transcript and does not invent isolation evidence", () => {
	const { port, snapshot, workers } = fixture();
	workers.getLaneRecords = () => [];
	expect(inspectOperatorWorker(port, target).isolation).toBe("unknown");
	workers.readWorkerAgentTranscript.mockImplementationOnce(() => {
		Object.assign(snapshot.agents.worker!, { status: "retired" });
		return { agentId: "worker", cursor: 0, messages: [], resumeCursor: 0, omittedMessages: 0, serializedBytes: 2 };
	});
	expect(() => inspectOperatorWorker(port, target)).toThrow("assignment changed");
});

import { expect, it, vi } from "vitest";
import {
	canUseUnscopedWorkerTranscript,
	goalWorkerContinuationAllowed,
} from "../src/core/delegation/worker-control-mailbox-admission.ts";
import { WorkerTaskReconciler } from "../src/core/delegation/worker-task-reconciliation.ts";

vi.mock("../src/core/delegation/worker-control-mailbox-admission.ts", () => ({
	goalWorkerContinuationAllowed: vi.fn(),
	canUseUnscopedWorkerTranscript: vi.fn(),
}));
vi.mock("../src/core/util/runtime-generation-admission.ts", () => ({
	runtimeGenerationAdmission: () => ({ tryAdmitWork: () => ({ assertCurrent() {}, release() {} }) }),
}));

function fixture(status: "active" | "completed", canFail: boolean) {
	const agent = { agentId: "worker", status: "registered", resumeContext: { sessionFile: "worker.jsonl" } };
	const pending = [
		{
			messageId: "goal",
			kind: "follow_up",
			content: "goal work",
			delegationObjectiveId: "delegation-a",
			task: { kind: "agent_turn" },
		},
		{ messageId: "other", kind: "follow_up", content: "other work", task: { kind: "agent_turn" } },
	];
	const mailbox = {
		pendingTaskBearing: () => pending,
		deadLetterOrdinaryTask: vi.fn((id: string) => {
			if (!canFail) return false;
			const index = pending.findIndex((message) => message.messageId === id);
			if (index < 0) return false;
			pending.splice(index, 1);
			return true;
		}),
		getMessage: (id: string) => pending.find((message) => message.messageId === id),
	};
	const lifecycle = {
		getAgent: () => agent,
		getTaskRuntimeSnapshot: () => ({ objectives: { "delegation-a": { objective: { status } } } }),
	};
	const transcript = { reconcileControlTranscript: vi.fn(() => ({ delivered: false })) };
	const port = {
		options: { getLifecycle: () => lifecycle, warn: vi.fn() },
		getMailbox: () => mailbox,
		transcript,
		reconcilingTaskBearingAgentIds: new Set<string>(),
		taskBearingContinuationAgentIds: new Set<string>(),
		runtimeWaiters: new Map(),
		activityForAgent: () => "active",
		beginWorkerReplyAcknowledgement: vi.fn(),
		controlMessageAttempt: () => undefined,
		notifyStateChangedBestEffort: vi.fn(),
	};
	return { reconciler: new WorkerTaskReconciler(port as never), mailbox, pending, transcript, port, agent };
}

it("dead-letters closed ordinary goal work and continues to unrelated queued work", () => {
	vi.mocked(goalWorkerContinuationAllowed).mockReturnValue(false);
	const f = fixture("completed", true);
	expect(f.reconciler.reconcileTaskBearingMailbox("worker")).toMatchObject({ skipReason: "worker_active" });
	expect(f.mailbox.deadLetterOrdinaryTask).toHaveBeenCalledWith("goal", "leader_goal_closed");
	expect(f.pending.map((message) => message.messageId)).toEqual(["other"]);
	expect(f.transcript.reconcileControlTranscript).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
});

it("retains an unresolved goal obligation while allowing unrelated work to advance", () => {
	vi.mocked(goalWorkerContinuationAllowed).mockReturnValue(false);
	const f = fixture("active", false);
	expect(f.reconciler.reconcileTaskBearingMailbox("worker")).toMatchObject({ skipReason: "worker_active" });
	expect(f.pending.map((message) => message.messageId)).toEqual(["goal", "other"]);
	expect(f.port.options.warn).not.toHaveBeenCalled();
	expect(f.transcript.reconcileControlTranscript).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
});

it("retains an unscoped message rather than appending it into a scoped worker transcript", () => {
	const f = fixture("active", false);
	delete (f.pending[0] as { delegationObjectiveId?: string }).delegationObjectiveId;
	f.port.activityForAgent = () => "idle";
	Object.assign(f.port, { isDisposed: () => false });
	Object.assign(f.port.options, { agentDir: "/fixture", taskStartHeadroomSkipReason: () => "room_exhausted" });
	vi.mocked(canUseUnscopedWorkerTranscript).mockReturnValue(false);
	expect(f.reconciler.reconcileTaskBearingMailbox("worker", "goal")).toMatchObject({
		skipReason: "room_exhausted:goal_message_retained",
	});
	expect(f.pending.map((message) => message.messageId)).toContain("goal");
	expect(f.mailbox.deadLetterOrdinaryTask).not.toHaveBeenCalled();
	expect(f.transcript.reconcileControlTranscript).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
});

it("never appends a retained goal obligation through terminal transcript fallback", () => {
	const f = fixture("active", false);
	f.port.activityForAgent = () => "idle";
	const settle = Reflect.get(f.reconciler, "settleTerminalTaskBearingMessage");
	expect(
		settle.call(
			f.reconciler,
			f.agent,
			f.mailbox,
			f.pending[0],
			{ started: false, skipReason: "worker_task_terminal_failed" },
			"goal",
		),
	).toMatchObject({ skipReason: "worker_task_terminal_failed:goal_message_retained" });
	expect(f.transcript.reconcileControlTranscript).not.toHaveBeenCalled();
});

it("fails an ordinary goal task rather than appending it when reuse is refused", () => {
	vi.mocked(goalWorkerContinuationAllowed).mockReturnValue(true);
	const f = fixture("active", true);
	f.port.activityForAgent = () => "idle";
	Object.assign(f.port, { isDisposed: () => false });
	Object.assign(f.port.options, { agentDir: "/fixture", taskStartHeadroomSkipReason: () => "room_exhausted" });
	expect(f.reconciler.reconcileTaskBearingMailbox("worker", "goal")).toMatchObject({
		skipReason: "room_exhausted:goal_message_failed",
	});
	expect(f.mailbox.deadLetterOrdinaryTask).toHaveBeenCalledWith("goal", "room_exhausted");
	expect(f.transcript.reconcileControlTranscript).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
});

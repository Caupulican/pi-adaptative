import { expect, it, vi } from "vitest";
import { goalWorkerDispatchCompatible } from "../src/core/delegation/goal-worker-ceiling.ts";
import { WorkerAgentControlCoordinator } from "../src/core/delegation/worker-agent-control-coordinator.ts";

vi.mock("../src/core/delegation/goal-worker-ceiling.ts", () => ({ goalWorkerDispatchCompatible: vi.fn() }));

it("checks goal authority before reusing a peer, while ordinary sends remain available", () => {
	const control = Object.create(WorkerAgentControlCoordinator.prototype) as WorkerAgentControlCoordinator;
	const internal = control as unknown as {
		options: unknown;
		requireControl(): void;
		requireKnownAgent(): unknown;
		senderTurn(): unknown;
		followUpAcceptedAgent(): unknown;
	};
	const dispatch = { taskId: "recipient-task" };
	internal.options = {
		getCwd: () => "/project",
		getLifecycle: () => ({
			getTaskRuntimeSnapshot: () => ({}),
			getAgentTurnDispatch: () => dispatch,
		}),
	};
	vi.spyOn(internal, "requireControl").mockImplementation(() => undefined);
	vi.spyOn(internal, "requireKnownAgent").mockReturnValue({ agentId: "recipient" });
	const turn = vi.spyOn(internal, "senderTurn").mockReturnValue({ objectiveId: "delegation-one" });
	const deliver = vi.spyOn(internal, "followUpAcceptedAgent").mockReturnValue({ messageId: "accepted" });
	vi.mocked(goalWorkerDispatchCompatible).mockReturnValue(false);
	const send = () => control.messageWorkerPeer("recipient", "work", { senderAgentId: "sender" });
	expect(send).toThrow(/does not have this goal's authority/);
	expect(deliver).not.toHaveBeenCalled();
	expect(goalWorkerDispatchCompatible).toHaveBeenCalledWith({}, "delegation-one", "/project", dispatch, undefined);
	vi.mocked(goalWorkerDispatchCompatible).mockReturnValue(true);
	expect(send()).toMatchObject({ messageId: "accepted" });
	turn.mockReturnValue(undefined);
	vi.mocked(goalWorkerDispatchCompatible).mockClear();
	expect(send()).toMatchObject({ messageId: "accepted" });
	expect(goalWorkerDispatchCompatible).not.toHaveBeenCalled();
});

it("refuses to turn a goal's start into an untagged new task", () => {
	const control = Object.create(WorkerAgentControlCoordinator.prototype) as WorkerAgentControlCoordinator;
	const internal = control as unknown as {
		requireControl(): void;
		findSessionPeer(): unknown;
		assertControlScope(): void;
		senderTurn(): unknown;
	};
	vi.spyOn(internal, "requireControl").mockImplementation(() => undefined);
	vi.spyOn(internal, "findSessionPeer").mockReturnValue({ agentId: "recipient" });
	vi.spyOn(internal, "assertControlScope").mockImplementation(() => undefined);
	vi.spyOn(internal, "senderTurn").mockReturnValue({ objectiveId: "delegation-one" });
	expect(() => control.startWorkerAgentTask("recipient", "work", { callerAgentId: "sender" })).toThrow(
		/untagged new task/,
	);
});

it("keeps the sender's goal in the replay intent instead of dropping it", () => {
	const control = Object.create(WorkerAgentControlCoordinator.prototype) as WorkerAgentControlCoordinator;
	const internal = control as unknown as {
		options: unknown;
		sessionRootAddress: string;
		admit: (agent: unknown, operation: () => unknown) => unknown;
		assertGoalContinuation(): void;
		assertIdempotencyTarget(): void;
		isAcceptedControlReplay(): boolean;
		senderTurn(): unknown;
		runtimeSnapshot(): unknown;
		getMailbox(): unknown;
		enqueuePeerMessage(agent: unknown, kind: string, content: string, options: unknown): unknown;
	};
	internal.options = { parentSessionId: "session" };
	internal.sessionRootAddress = "root";
	internal.admit = (_agent, operation) => operation();
	vi.spyOn(internal, "assertGoalContinuation").mockImplementation(() => undefined);
	vi.spyOn(internal, "assertIdempotencyTarget").mockImplementation(() => undefined);
	vi.spyOn(internal, "isAcceptedControlReplay").mockReturnValue(true);
	vi.spyOn(internal, "senderTurn").mockReturnValue({ objectiveId: "delegation-a" });
	vi.spyOn(internal, "runtimeSnapshot").mockReturnValue({ agents: {} });
	const enqueue = vi.fn(() => ({ status: "retained", created: false }));
	vi.spyOn(internal, "getMailbox").mockReturnValue({ getMessage: () => ({}), enqueueWithReceipt: enqueue });
	internal.enqueuePeerMessage({ agentId: "recipient" }, "follow_up", "work", {
		senderAgentId: "sender",
		idempotencyKey: "key",
	});
	expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ delegationObjectiveId: "delegation-a" }));
});

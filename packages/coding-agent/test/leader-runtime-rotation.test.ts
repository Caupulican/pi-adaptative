import { expect, it, vi } from "vitest";
import { goalWorkerDispatchCompatible } from "../src/core/delegation/goal-worker-ceiling.ts";
import { LeaderController } from "../src/core/delegation/leader-controller.ts";
import { leaderRuntimePorts } from "../src/core/delegation/leader-runtime.ts";

vi.mock("../src/core/delegation/goal-worker-ceiling.ts", () => ({ goalWorkerDispatchCompatible: vi.fn() }));
vi.mock("../src/core/delegation/worker-nested-start.ts", () => ({ contractGrantsChildren: () => true }));

function fixture() {
	const agent = { agentId: "runtime", status: "active", activity: "idle" as string, dispatch: "completed" as string };
	let pending = false;
	let objective = "delegation-old";
	const retire = vi.fn();
	const ports = leaderRuntimePorts({
		bindings: { runtime: () => "runtime", runtimes: () => ["runtime"], botOf: () => undefined },
		fleet: () => ({ openShare: vi.fn(), closeShare: vi.fn() }),
		control: {
			listWorkerAgents: () => [agent],
			hasPendingControlMessages: () => pending,
			retireWorkerAgent: retire,
		},
		dispatch: () => ({ taskId: "task", executionContract: {} }),
		snapshot: () => ({ tasks: { task: { task: { objectiveId: objective } } } }),
		cwd: () => "/project",
	} as never);
	return {
		agent,
		ports,
		retire,
		setPending: (value: boolean) => {
			pending = value;
		},
		setObjective: (value: string) => {
			objective = value;
		},
	};
}

it("keeps a compatible goal generation and rotates an idle incompatible one", () => {
	const f = fixture();
	vi.mocked(goalWorkerDispatchCompatible).mockReturnValueOnce(true).mockReturnValueOnce(false);
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-goal")).toBe(true);
	expect(f.retire).not.toHaveBeenCalled();
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(true);
	expect(f.retire).toHaveBeenCalledWith("runtime", undefined);
});

it("waits for incompatible active work and unread mail instead of retiring or steering it", () => {
	const f = fixture();
	vi.mocked(goalWorkerDispatchCompatible).mockReturnValue(false);
	f.agent.activity = "active";
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
	f.agent.activity = "idle";
	f.setPending(true);
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
	f.setPending(false);
	f.agent.dispatch = "queued";
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
	expect(f.retire).not.toHaveBeenCalled();
});

it("rotates a finished delegation before owner chat but keeps an ordinary owner runtime", () => {
	const f = fixture();
	expect(f.ports.prepareLeaderRuntime("leader")).toBe(true);
	expect(f.retire).toHaveBeenCalledOnce();
	f.retire.mockClear();
	f.setObjective("owner-task");
	expect(f.ports.prepareLeaderRuntime("leader")).toBe(true);
	expect(f.retire).not.toHaveBeenCalled();
});

it("refuses a goal update before it can reach an incompatible worker", async () => {
	const send = vi.fn();
	const prepareLeaderRuntime = vi.fn(() => false);
	const controller = new LeaderController({ send, prepareLeaderRuntime } as never);
	const sendToLeader = (
		controller as unknown as {
			sendToLeader(alias: string, text: string, objective: string): Promise<void>;
		}
	).sendToLeader.bind(controller);
	await expect(sendToLeader("leader", "update", "delegation-goal")).rejects.toThrow(/busy|unread/);
	expect(send).not.toHaveBeenCalled();
	controller.dispose();
});

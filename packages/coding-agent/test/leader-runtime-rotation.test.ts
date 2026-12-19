import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { goalWorkerDispatchCompatible } from "../src/core/delegation/goal-worker-ceiling.ts";
import { LeaderController } from "../src/core/delegation/leader-controller.ts";
import { leaderRuntimePorts } from "../src/core/delegation/leader-runtime.ts";
import { WorkerAgentMailbox } from "../src/core/delegation/worker-agent-control.ts";
import { assertAgentHasNoLiveDescendant } from "../src/core/orchestration/agent-retirement-lineage.ts";
import { deriveCarry } from "../src/core/orchestration/retention-eligibility.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

vi.mock("../src/core/delegation/goal-worker-ceiling.ts", () => ({ goalWorkerDispatchCompatible: vi.fn() }));
vi.mock("../src/core/delegation/worker-nested-start.ts", () => ({ contractGrantsChildren: () => true }));

function fixture() {
	const agent = { agentId: "runtime", status: "active", activity: "idle" as string, dispatch: "completed" as string };
	let pending = false;
	let objective = "delegation-old";
	const retire = vi.fn();
	const ports = leaderRuntimePorts({
		bindings: {
			runtime: () => "runtime",
			runtimes: () => ["runtime"],
			botOf: () => ({ agentId: "leader" }),
			generationContext: (id: string) => ({ agentId: id }),
		},
		fleet: () => ({ openShare: vi.fn(), closeShare: vi.fn() }),
		control: {
			listWorkerAgents: () => [agent],
			hasOpenControlObligations: () => pending,
			retireWorkerAgent: retire,
		},
		snapshot: () => ({
			agents: { runtime: { agentId: "runtime", status: "registered" } },
			attempts: {
				attempt: {
					agentId: "runtime",
					attemptId: "attempt",
					taskId: "task",
					status: "completed",
					dispatch: { taskId: "task", executionContract: {} },
				},
			},
			objectives: {},
			tasks: { task: { task: { objectiveId: objective } } },
		}),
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

function lineageFixture() {
	const group = `group-v2-${"a".repeat(32)}`;
	const agents: Record<
		string,
		{
			agentId: string;
			parentAgentId?: string;
			status: string;
			prunedTurns?: {
				count: number;
				last: {
					attemptId: string;
					taskId: string;
					objectiveId: string;
					status: string;
					acceptanceCriterionIds: string[];
					dispatch: { taskId: string; executionContract: object };
				};
			};
		}
	> = {
		runtime: { agentId: "runtime", status: "registered" },
		child: { agentId: "child", parentAgentId: "runtime", status: "registered" },
		grandchild: { agentId: "grandchild", parentAgentId: "child", status: "registered" },
		unrelated: { agentId: "unrelated", status: "registered" },
		[group]: { agentId: group, status: "registered" },
	};
	const views = Object.values(agents).map((agent) => ({
		agentId: agent.agentId,
		status: "registered",
		activity: "idle",
		dispatch: "completed",
	}));
	const tasks: Record<string, { task: { objectiveId: string; acceptanceCriterionIds: string[] } }> =
		Object.fromEntries(
			Object.keys(agents).map((id) => [id, { task: { objectiveId: "delegation-old", acceptanceCriterionIds: [] } }]),
		);
	const objectives: Record<string, { objective: { status: string } }> = {
		"delegation-old": { objective: { status: "completed" } },
	};
	const attempts: Record<
		string,
		{
			agentId?: string;
			attemptId?: string;
			taskId?: string;
			status: string;
			dispatch: object;
			modelTransfer?: object;
		}
	> = Object.fromEntries(
		Object.keys(agents).map((id) => [
			`attempt-${id}`,
			{
				agentId: id,
				attemptId: `attempt-${id}`,
				taskId: id,
				status: "completed",
				dispatch: { taskId: id, executionContract: {} },
			},
		]),
	);
	const obligations = new Set<string>();
	const mailboxes = new Map<string, () => WorkerAgentMailbox>();
	const retired = vi.fn((id: string) => {
		assertAgentHasNoLiveDescendant({ agents } as never, id);
		agents[id]!.status = "retired";
	});
	const ports = leaderRuntimePorts({
		bindings: {
			runtime: () => "runtime",
			runtimes: () => ["runtime", group],
			botOf: (id: string) =>
				id === "runtime" ? { agentId: "leader" } : id === "child" ? { agentId: "helper" } : undefined,
			generationContext: (id: string) => (id === group ? { agentId: "leader", teamId: "room" } : { agentId: id }),
		},
		fleet: () => ({ openShare: vi.fn(), closeShare: vi.fn() }),
		control: {
			listWorkerAgents: () => views,
			hasOpenControlObligations: (id: string) =>
				obligations.has(id) || mailboxes.get(id)?.().getResourceSnapshot().hasOpenObligation === true,
			retireWorkerAgent: retired,
		},
		snapshot: () => ({ agents, attempts, objectives, tasks }),
		cwd: () => "/project",
	} as never);
	return { ports, agents, views, tasks, attempts, objectives, obligations, mailboxes, retired, group };
}

it("rotates only a drained old-goal lineage from leaves to its direct leader", () => {
	vi.mocked(goalWorkerDispatchCompatible).mockReturnValue(false);
	const f = lineageFixture();
	expect(f.ports.runtimesOf("leader")).toEqual(["runtime"]);
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(true);
	expect(f.retired.mock.calls.map(([id]) => id)).toEqual(["grandchild", "child", "runtime"]);
	expect(f.agents.unrelated?.status).toBe("registered");
	expect(f.agents[f.group]?.status).toBe("registered");
});

it.each([
	"active",
	"suspended",
	"transfer",
	"pending",
	"open-reply",
	"new-work",
	"missing-child-scope",
	"open-goal",
	"group-child",
])("defers the entire rotation when a descendant has %s", (kind) => {
	vi.mocked(goalWorkerDispatchCompatible).mockReturnValue(false);
	const f = lineageFixture();
	if (kind === "active") f.views.find((view) => view.agentId === "grandchild")!.activity = "active";
	if (kind === "suspended") f.attempts.retry = { agentId: "grandchild", status: "suspended", dispatch: {} };
	if (kind === "transfer")
		f.attempts.transfer = {
			status: "completed",
			dispatch: {},
			modelTransfer: { sourceAgentId: "child", status: "successor_admitted" },
		};
	if (kind === "pending" || kind === "open-reply") f.obligations.add("child");
	if (kind === "new-work") f.tasks.child!.task.objectiveId = "session-other";
	if (kind === "missing-child-scope") delete f.tasks.child;
	if (kind === "open-goal") f.objectives["delegation-old"]!.objective.status = "active";
	if (kind === "group-child") f.agents[f.group]!.parentAgentId = "child";
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
	expect(f.retired).not.toHaveBeenCalled();
});

it("rotates reopened parent and descendants using retained terminal goal provenance", () => {
	vi.mocked(goalWorkerDispatchCompatible).mockReturnValue(false);
	const f = lineageFixture();
	const carry = deriveCarry({ agents: f.agents, attempts: f.attempts, tasks: f.tasks } as never, {
		attemptIds: ["attempt-runtime", "attempt-child", "attempt-grandchild"],
	});
	for (const id of ["runtime", "child", "grandchild"]) {
		expect(carry.has(id)).toBe(true);
		f.agents[id]!.prunedTurns = JSON.parse(JSON.stringify(carry.get(id)));
		delete f.attempts[`attempt-${id}`];
		delete f.tasks[id];
	}
	delete f.objectives["delegation-old"];
	// The persisted carry is detached on reopen; no task or objective is restored with it.
	for (const id of ["runtime", "child", "grandchild"]) f.agents[id] = JSON.parse(JSON.stringify(f.agents[id]));
	f.agents.child!.prunedTurns!.last.objectiveId = "delegation-other";
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
	expect(f.retired).not.toHaveBeenCalled();
	f.agents.child!.prunedTurns!.last.objectiveId = "delegation-old";
	f.agents.child!.prunedTurns!.last.status = "running";
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
	expect(f.retired).not.toHaveBeenCalled();
	f.agents.child!.prunedTurns!.last.status = "completed";
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(true);
	expect(f.retired.mock.calls.map(([id]) => id)).toEqual(["grandchild", "child", "runtime"]);
});

it("does not infer a retired goal from missing or nonterminal carried evidence", () => {
	vi.mocked(goalWorkerDispatchCompatible).mockReturnValue(false);
	const f = lineageFixture();
	delete f.tasks.runtime;
	delete f.objectives["delegation-old"];
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
	expect(f.retired).not.toHaveBeenCalled();
	f.agents.runtime!.prunedTurns = {
		count: 1,
		last: {
			attemptId: "old",
			taskId: "runtime",
			objectiveId: "delegation-old",
			status: "running",
			acceptanceCriterionIds: [],
			dispatch: { taskId: "runtime", executionContract: {} },
		},
	};
	delete f.attempts["attempt-runtime"];
	expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
	expect(f.retired).not.toHaveBeenCalled();
});

it("resumes a partially retired goal at the remaining leaves", () => {
	vi.mocked(goalWorkerDispatchCompatible).mockReturnValue(false);
	const f = lineageFixture();
	f.agents.grandchild!.status = "retired";
	expect(f.ports.prepareLeaderRuntime("leader")).toBe(true);
	expect(f.retired.mock.calls.map(([id]) => id)).toEqual(["child", "runtime"]);
});

it("defers across mailbox reopen until both pending messages and reply acknowledgements drain", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "leader-rotation-mail-"));
	try {
		vi.mocked(goalWorkerDispatchCompatible).mockReturnValue(false);
		const f = lineageFixture();
		const options = {
			agentDir,
			orchestrationHome: ownerOrchestrationHome(agentDir),
			parentSessionId: "parent",
			agentId: "child",
		};
		const reopen = () => new WorkerAgentMailbox(options);
		f.mailboxes.set("child", reopen);
		const request = reopen().enqueue({
			kind: "follow_up",
			content: "Question",
			senderAgentId: "peer",
			expectReply: true,
		});
		const pending = reopen().enqueue({ kind: "follow_up", content: "Another message" });
		reopen().acknowledgeDelivered(request.messageId);
		expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
		expect(reopen().beginReplyAcknowledgement(request.messageId, "reply", "Answer")).toBe(true);
		expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
		expect(reopen().commitReplyAcknowledgement(request.messageId, "reply")).toBe(true);
		expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(false);
		reopen().acknowledgeDelivered(pending.messageId);
		expect(f.ports.prepareLeaderRuntime("leader", "delegation-new")).toBe(true);
		expect(f.retired.mock.calls.map(([id]) => id)).toEqual(["grandchild", "child", "runtime"]);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

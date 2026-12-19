/** Late goal mail must not become input to the leader's next goal. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { RootBotReplies, sendRootBotReply } from "../src/core/bots/root-bot-replies.ts";
import { RootBots, type RootBotsPorts } from "../src/core/bots/root-bots.ts";
import { LeaderController } from "../src/core/delegation/leader-controller.ts";
import type { LeaderControllerDeps } from "../src/core/delegation/leader-controller-ports.ts";
import type { DelegationRecord } from "../src/core/delegation/leader-delegation-ledger.ts";
import type { GoalMailEnd } from "../src/core/delegation/worker-mail-ledger.ts";
import type { BackgroundLaneControllerDeps } from "../src/core/orchestration/background-lane-deps.ts";
import type { ParentInputDelivery } from "../src/core/parent-input-delivery.ts";

it("sends a closed goal's reply to the parent once, never the leader's later goal, and attributes late spend", async () => {
	const dir = mkdtempSync(join(tmpdir(), "root-late-goal-"));
	try {
		const now = () => 1_000;
		const timers = { now, setTimeout: () => 0, clearTimeout: () => undefined };
		const session = { getSessionId: () => "session", getSessionFile: () => join(dir, "session.jsonl") };
		const deps = {
			getSessionManager: () => session,
			getTimers: () => ({ port: () => timers }),
			emit: vi.fn(),
		} as unknown as BackgroundLaneControllerDeps;
		const followUp = vi.fn(() => ({ messageId: "accepted", started: true, steering: false }));
		let leader: LeaderController;
		const host = new RootBots(deps, {
			leaders: () => leader,
			workers: () => [{ agentId: "worker", status: "idle" }],
			botOf: () => "leader",
			followUp,
			snapshot: () => ({ agents: {}, attempts: {} }),
		} as unknown as RootBotsPorts);
		leader = new LeaderController({ mail: host.workerMail, now, timers } as unknown as LeaderControllerDeps);
		vi.spyOn(leader["ledger"], "get").mockImplementation((id) => {
			if (id === "goal-a") return { objectiveId: id, state: "closed" } as DelegationRecord;
			if (id === "goal-open") return { objectiveId: id, state: "running" } as DelegationRecord;
			return undefined;
		});
		vi.spyOn(leader, "currentFor").mockReturnValue({ objectiveId: "goal-b", state: "running" } as DelegationRecord);
		host.workerMail.sent({ mailId: "mail-a", objectiveId: "goal-a", agentId: "helper", worker: "worker", hop: 1 });
		host.workerMail.sent({
			mailId: "mail-open",
			objectiveId: "goal-open",
			agentId: "helper",
			worker: "worker",
			hop: 1,
		});
		const reply = { replyId: "reply:mail-open", agentId: "helper", text: "evidence", thirdParty: false, hop: 2 };
		expect(host["toWorker"]("worker", reply)).toBe("taken");
		expect(followUp).toHaveBeenCalledWith(
			"worker",
			"evidence",
			expect.objectContaining({ delegationObjectiveId: "goal-open" }),
		);
		followUp.mockClear();
		expect(host["toWorker"]("worker", { ...reply, replyId: "reply:unknown" })).toEqual({ goalUnknown: true });
		const delivered: ParentInputDelivery[] = [];
		let failSettlement = true;
		const mailEnded = vi.fn((id: string, end: GoalMailEnd) => {
			if (failSettlement) {
				failSettlement = false;
				throw new Error("temporary ledger failure");
			}
			leader.mailEnded(id.slice("reply:".length), end);
		});
		const reader = new RootBotReplies({
			agentDir: () => dir,
			sessionId: () => "session",
			timers,
			toWorker: (worker, reply) => host["toWorker"](worker, reply),
			mailEnded,
			warn: vi.fn(),
			setAside: vi.fn(),
			origin: () => ({ sessionId: "session", leafId: "request" }),
			hasDelivered: (id) => delivered.some((item) => item.deliveryId === id),
			deliver: async (item) => {
				delivered.push(item);
			},
		});
		sendRootBotReply(
			dir,
			now,
			{
				rootSessionId: "session",
				replyId: "reply:mail-a",
				agentId: "helper",
				worker: "worker",
				hop: 2,
				thirdParty: true,
				answer: "Late evidence",
				meteredUsd: 0.4,
			},
			vi.fn(),
		);
		expect(await reader["pass"]()).toBe(false);
		expect(await reader["pass"]()).toBe(true);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toMatchObject({
			deliveryId: "reply:mail-a",
			message: { details: { thirdParty: true, botReply: { worker: "worker", objectiveId: "goal-a", hop: 2 } } },
		});
		expect(delivered[0]!.message.content).toContain("The goal goal-a has ended");
		expect(followUp).not.toHaveBeenCalled();
		expect(host.workerMail.goalSpentUsd("goal-a")).toBe(0.4);
		expect(host.workerMail.goalSpentUsd("goal-b")).toBe(0);
		expect(leader.goalOfMail("mail-a")).toEqual({ objectiveId: "goal-a", state: "closed" });
		leader.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

import { expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { observeTaskStepsContract } from "../src/core/tasks/task-contract-monitor.ts";

it("counts logical turns, including canceled retries, without leaking advisories across a session change", () => {
	let emit!: (event: object) => void;
	const off = vi.fn();
	const offActivity = vi.fn();
	const handoff = { continues: false, hosting: false, scheduled: false };
	const sendCustomMessage = vi.fn(async () => {});
	const session = {
		sessionId: "a",
		subscribe: (listener: typeof emit) => {
			emit = listener;
			return off;
		},
		selfCompactionHandoff: { state: () => handoff },
		nativeActivity: {
			foreground: { isBusy: false },
			subscribeActivity: () => offActivity,
		},
		getTaskStepsStateSnapshot: () => ({ steps: [{ id: "one", status: "pending" }] }),
		sendCustomMessage,
	};
	let current = true;
	const stop = observeTaskStepsContract(session as unknown as AgentSession, () => current);
	const start = () => emit({ type: "agent_start" });
	const end = () => emit({ type: "agent_end", messages: [] });
	const turn = () => {
		start();
		end();
	};
	turn();
	turn();
	session.sessionId = "b";
	start();
	emit({ type: "agent_end", messages: [], willRetry: true });
	emit({ type: "auto_retry_start" });
	emit({ type: "auto_retry_end", success: false });
	start();
	handoff.continues = true;
	end();
	handoff.hosting = true;
	start();
	handoff.continues = false;
	handoff.hosting = false;
	end();
	expect(sendCustomMessage).not.toHaveBeenCalled();
	turn();
	turn();
	expect(sendCustomMessage).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			customType: "task_contract_nudge",
			display: false,
			content: expect.stringContaining("Defer checklist changes on read-only turns."),
		}),
		{ deliverAs: "nextTurn" },
	);
	current = false;
	session.sessionId = "c";
	turn();
	turn();
	turn();
	expect(sendCustomMessage).toHaveBeenCalledOnce();
	stop();
	expect(off).toHaveBeenCalledOnce();
	expect(offActivity).toHaveBeenCalledOnce();
});

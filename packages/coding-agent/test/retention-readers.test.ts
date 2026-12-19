import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WorkerAgentMailbox } from "../src/core/delegation/worker-agent-control.ts";
import { workerMailboxPath } from "../src/core/delegation/worker-mailbox-record.ts";
import { delegatedMessagesPending, hasPendingControlMessages } from "../src/core/orchestration/retention-readers.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

it("rereads pending work and holds every delegation but only the affected agent on an unreadable mailbox", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "retention-mailbox-"));
	try {
		const orchestrationHome = ownerOrchestrationHome(agentDir);
		const scope = { agentDir, orchestrationHome, sessionId: "parent", warn: vi.fn() };
		const mailbox = new WorkerAgentMailbox({
			agentDir,
			orchestrationHome,
			parentSessionId: scope.sessionId,
			agentId: "worker",
		});
		const read = () => delegatedMessagesPending(scope, ["other", "worker"]);
		const { messageId } = mailbox.enqueueWithReceipt({
			kind: "follow_up",
			content: "Continue",
			delegationObjectiveId: "delegation-one",
		});
		const pending = read();
		expect(pending("delegation-one")).toBe(true);
		expect(pending("delegation-two")).toBe(false);
		expect(hasPendingControlMessages(scope, "worker")).toBe(true);
		mailbox.acknowledgeDelivered(messageId);
		expect(hasPendingControlMessages(scope, "worker")).toBe(false);
		expect(read()("delegation-one")).toBe(false);
		expect(scope.warn).not.toHaveBeenCalled();

		writeFileSync(workerMailboxPath(orchestrationHome, scope.sessionId, "worker"), "{");
		expect(read()("delegation-two")).toBe(true);
		expect(hasPendingControlMessages(scope, "worker")).toBe(true);
		expect(hasPendingControlMessages(scope, "other")).toBe(false);
		expect(scope.warn).toHaveBeenCalledTimes(2);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { leaderMessageSource } from "../src/core/bots/bot-operator-message-options.ts";
import { WorkerAgentMailbox } from "../src/core/delegation/worker-agent-control.ts";
import { sessionRootWorkerMessageOptions } from "../src/core/delegation/worker-control-mailbox-admission.ts";
import { ownerOrchestrationHome } from "../src/core/storage/agent-paths.ts";

it("keeps linked leader provenance when the root delivers its result to a local parent worker", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-leader-parent-origin-"));
	try {
		const { agentWords, ...messageOptions } = sessionRootWorkerMessageOptions(
			{
				...leaderMessageSource({ fromLeader: "linked-builder", thirdParty: true }, () => {
					throw new Error("A linked machine cannot claim a local leader's sender identity.");
				}),
				idempotencyKey: "child-outcome-1",
				delegationObjectiveId: "delegation-parent",
			},
			"session_root",
			undefined,
		);
		const mailbox = new WorkerAgentMailbox({
			agentDir: dir,
			orchestrationHome: ownerOrchestrationHome(dir),
			parentSessionId: "sess-leader-parent-origin",
			agentId: "local-parent",
		});
		// The coordinator converts root-only agentWords into the mailbox's durable turnOrigin field.
		expect(agentWords?.turnOrigin).toMatchObject({ v: 1, k: "worker-result", thirdParty: true });
		const accepted = mailbox.enqueueWithReceipt({
			kind: "follow_up",
			content: "Child result",
			...messageOptions,
			...(agentWords?.turnOrigin ? { turnOrigin: agentWords.turnOrigin } : {}),
		});
		const reopened = new WorkerAgentMailbox({
			agentDir: dir,
			orchestrationHome: ownerOrchestrationHome(dir),
			parentSessionId: "sess-leader-parent-origin",
			agentId: "local-parent",
		});
		const stored = reopened.getMessage(accepted.messageId);
		expect(stored?.turnOrigin).toMatchObject({ v: 1, k: "worker-result", thirdParty: true });
		expect(stored?.delegationObjectiveId).toBe("delegation-parent");
		expect(stored?.senderAgentId).toBe("session_root");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

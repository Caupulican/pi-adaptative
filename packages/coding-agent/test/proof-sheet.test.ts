import { createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { CHANNEL_REPLY_TOOL_NAME } from "../src/core/channels/channel-tool-names.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import { buildGoalProofSheet } from "../src/core/proof/goal-proof-sheet.ts";
import {
	buildWorkerProofSheet,
	type WorkerProofSheetInput,
	workerResultStakes,
} from "../src/core/proof/worker-proof-sheet.ts";
import type { SessionMessageEntry } from "../src/kernel/session/session-entries.ts";

it("uses the settled worker stakes and budgets both renderings including the cut notice", () => {
	const input: WorkerProofSheetInput = {
		laneId: "step",
		title: "Review Δ",
		claim: { changedFiles: ["constructor"], hostFindings: [{ code: "protected_path", text: "constructor" }] },
	};
	const sheet = buildWorkerProofSheet(input);
	expect(sheet.record).toMatchObject({
		level: "high",
		stakesFacts: workerResultStakes(input).facts,
		uncheckedFiles: ["constructor"],
	});
	expect(sheet.record.text).toContain("/quiz");
	expect(sheet.text).not.toContain("/quiz");
	const maxTextBytes = Buffer.byteLength(sheet.text.split("\n")[0]!) + 1;
	const cut = buildWorkerProofSheet({ ...input, maxTextBytes });
	for (const text of [cut.record.text, cut.text]) {
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxTextBytes);
		expect(text).toContain("proof sheet cut");
	}
});

it("reads one goal branch, keeping earlier citations separate from lifetime commands and successful sends", () => {
	const now = "2026-01-02T00:00:00.000Z";
	const branch: SessionMessageEntry[] = [];
	function record(id: string, timestamp: string, name: string, args: Record<string, unknown>, isError = false) {
		branch.push(
			{
				type: "message",
				id,
				parentId: null,
				timestamp,
				message: {
					role: "assistant",
					api: "openai-completions",
					provider: "fixture",
					model: "fixture",
					stopReason: "toolUse",
					timestamp: 1,
					usage: createEmptyUsage(),
					content: [{ type: "toolCall", id, name, arguments: args }],
				},
			},
			{
				type: "message",
				id: `${id}-result`,
				parentId: id,
				timestamp,
				message: { role: "toolResult", toolCallId: id, toolName: name, isError, timestamp: 2, content: [] },
			},
		);
	}
	record("prior", "2026-01-01T00:00:00.000Z", "bash", { command: "git push" });
	record("during", now, "bash", { command: "echo ok" });
	record("sent", now, CHANNEL_REPLY_TOOL_NAME, { action: "send" });
	record("failed", now, CHANNEL_REPLY_TOOL_NAME, { action: "send" }, true);
	const getBranch = vi.fn(() => branch);
	const sheet = buildGoalProofSheet({
		state: {
			...createGoalState({ goalId: "g", userGoal: "Review", now }),
			evidence: [{ id: "old", kind: "tool", summary: "old", uri: "prior", verified: true, createdAt: now }],
		},
		sessionManager: { getBranch },
		cwd: process.cwd(),
		agentDir: process.cwd(),
	});
	expect(getBranch).toHaveBeenCalledTimes(1);
	expect(sheet.record).toMatchObject({
		level: "high",
		commandCount: 1,
		checks: [{ label: "git push", passed: true }],
		stakesFacts: ["1 message(s) or action(s) reached people outside the session"],
	});
	expect(sheet.text).toContain("1 other command(s)");
});

import { createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it, vi } from "vitest";
import { CHANNEL_REPLY_TOOL_NAME } from "../src/core/channels/channel-tool-names.ts";
import { createGoalState } from "../src/core/goals/goal-state.ts";
import { buildGoalProofSheet } from "../src/core/proof/goal-proof-sheet.ts";
import { readSessionCommandReceipts } from "../src/core/proof/session-command-receipts.ts";
import {
	buildWorkerProofSheet,
	type WorkerProofSheetInput,
	workerResultStakes,
} from "../src/core/proof/worker-proof-sheet.ts";
import type { SessionEntry, SessionMessageEntry } from "../src/kernel/session/session-entries.ts";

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

it("uses host command outcomes for worker proof and file coverage", () => {
	const sheet = buildWorkerProofSheet({
		laneId: "step",
		title: "Review",
		claim: {
			changedFiles: ["missing.ts", "nonzero.ts", "zero.ts", "error.ts"],
			hostFindings: [{ code: "protected_path", text: "protected" }],
			commandReceipts: [
				{ id: "missing", tool: "bash", command: "npx vitest missing.ts", isError: false },
				{ id: "nonzero", tool: "bash", command: "npx vitest nonzero.ts", isError: false, exitCode: 1 },
				{ id: "zero", tool: "bash", command: "npx vitest zero.ts", isError: false, exitCode: 0 },
				{ id: "error", tool: "bash", command: "npx vitest error.ts", isError: true, exitCode: 0 },
			],
		},
	});
	expect(sheet.text).toContain("npx vitest missing.ts -> result not recorded");
	expect(sheet.text).toContain("npx vitest nonzero.ts -> failed (exit 1)");
	expect(sheet.text).toContain("npx vitest zero.ts -> passed (exit 0)");
	expect(sheet.text).toContain("npx vitest error.ts -> failed (exit 0)");
	expect(sheet.record.failedCommands).toBe(2);
	expect(sheet.record.uncheckedFiles).toEqual(["missing.ts", "nonzero.ts", "error.ts"]);
});

it("keeps background handoffs unknown until the matching terminal and honors terminal exit codes", () => {
	const now = "2026-01-02T00:00:00.000Z";
	const branch: SessionEntry[] = [];
	function record(id: string, details?: Record<string, unknown>) {
		branch.push(
			{
				type: "message",
				id,
				parentId: null,
				timestamp: now,
				message: {
					role: "assistant",
					api: "openai-completions",
					provider: "fixture",
					model: "fixture",
					stopReason: "toolUse",
					timestamp: 1,
					usage: createEmptyUsage(),
					content: [{ type: "toolCall", id, name: "bash", arguments: { command: `npx vitest ${id}.ts` } }],
				},
			},
			{
				type: "message",
				id: `${id}-result`,
				parentId: id,
				timestamp: now,
				message: {
					role: "toolResult",
					toolCallId: id,
					toolName: "bash",
					isError: false,
					timestamp: 2,
					content: [],
					details,
				},
			},
		);
	}
	record("running", { sessionId: "session", taskId: "tool-task-1", status: "running" });
	record("completed", { sessionId: "session", taskId: "tool-task-2", status: "running" });
	record("failed", { sessionId: "session", taskId: "tool-task-3", status: "running" });
	record("malformed", { taskId: "tool-task-4", status: "running" });
	record("reused", { sessionId: "session", taskId: "tool-task-5", status: "running" });
	record("reused");
	record("uncertain", { sessionId: "session", taskId: "tool-task-6", status: "running" });
	record("success", { sessionId: "session", taskId: "tool-task-7", status: "running" });
	record("foreground-uncertain", {
		piToolInvocation: {
			version: 1,
			requestId: "req",
			executionScope: `context:${"a".repeat(32)}`,
			execution: "unknown",
			postprocessingFailures: [],
		},
	});
	record("unscoped-uncertain", {
		piToolInvocation: { version: 1, requestId: "req", execution: "unknown", postprocessingFailures: [] },
	});
	record("invalid-invocation", { piToolInvocation: {} });
	record("nonzero", { exitCode: 1 });
	record("legacy");
	branch.push({
		type: "custom_message",
		id: "terminal",
		parentId: null,
		timestamp: now,
		customType: "background-tool-completion",
		content: "done",
		display: true,
		details: {
			records: [
				{
					sessionId: "session",
					taskId: "tool-task-2",
					toolCallId: "completed",
					toolName: "bash",
					status: "completed",
				},
				{ sessionId: "session", taskId: "tool-task-3", toolCallId: "failed", toolName: "bash", status: "failed" },
				{ sessionId: "session", taskId: "wrong", toolCallId: "running", toolName: "bash", status: "completed" },
				{
					sessionId: "session",
					taskId: "tool-task-4",
					toolCallId: "malformed",
					toolName: "bash",
					status: "completed",
				},
				{ sessionId: "session", taskId: "tool-task-5", toolCallId: "reused", toolName: "bash", status: "failed" },
				{
					sessionId: "session",
					taskId: "tool-task-6",
					toolCallId: "uncertain",
					toolName: "bash",
					status: "completed",
					piToolInvocation: {
						version: 1,
						requestId: "req",
						executionScope: `context:${"a".repeat(32)}`,
						execution: "unknown",
						postprocessingFailures: [],
					},
				},
				{
					sessionId: "session",
					taskId: "tool-task-7",
					toolCallId: "success",
					toolName: "bash",
					status: "completed",
					piToolInvocation: {
						version: 1,
						requestId: "req",
						executionScope: `context:${"a".repeat(32)}`,
						execution: "completed",
						operationStatus: "success",
						postprocessingFailures: [],
					},
				},
			],
		},
	});
	const { calls } = readSessionCommandReceipts(branch, new Set(), now);
	expect(Object.fromEntries([...calls].map(([id, row]) => [id, row.outcome]))).toEqual({
		running: "unknown",
		completed: "passed",
		failed: "failed",
		malformed: "unknown",
		reused: "passed",
		uncertain: "unknown",
		success: "passed",
		"foreground-uncertain": "unknown",
		"unscoped-uncertain": "unknown",
		"invalid-invocation": "unknown",
		nonzero: "failed",
		legacy: "passed",
	});
	const sheet = buildGoalProofSheet({
		state: {
			...createGoalState({ goalId: "g", userGoal: "Review", now }),
			evidence: [
				{ id: "pending", kind: "tool", summary: "pending", uri: "running", verified: true, createdAt: now },
			],
		},
		sessionManager: { getBranch: () => branch },
		changedFiles: ["running.ts"],
		cwd: process.cwd(),
		agentDir: process.cwd(),
	});
	expect(sheet.record.checks).toEqual([]);
	expect(sheet.record.uncheckedFiles).toContain("running.ts");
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

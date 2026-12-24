import { createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { currentGoalWorkSource } from "../src/core/goals/goal-work-admission.ts";
import { resolvedGoalEvidenceObservation } from "../src/core/goals/requirement-coverage.ts";
import {
	producingCommand,
	resolveSessionToolEvidence,
	resolveSessionUserEvidence,
} from "../src/core/goals/session-goal-evidence.ts";
import { ownerSessionStorageRoots } from "../src/kernel/session/session-bundle-paths.ts";
import type { SessionMessageEntry } from "../src/kernel/session/session-entries.ts";
import { SessionManager } from "../src/kernel/session/session-manager.ts";
import { capturePreHookReceipts, finalizeToolResultDetails } from "../src/kernel/tool-result-events.ts";
import type { AgentRequestId } from "../src/kernel/types.ts";

it("uses the same owner history for goal context and pinned quotes across the first stamp", () => {
	const user = (id: string, content: string, turnOrigin?: SessionMessageEntry["turnOrigin"]): SessionMessageEntry => ({
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01",
		turnOrigin,
		message: { role: "user", content, timestamp: 1 },
	});
	const branch = [
		user("legacy", "first"),
		user("owner", "second", { v: 1, k: "owner-typed" }),
		user("unknown", "second"),
		user("blank", " ", { v: 1, k: "owner-typed" }),
	];
	const ledger = { currentTurnSources: () => [], findSource: () => undefined, sourceOfEntry: () => undefined };
	expect(currentGoalWorkSource(ledger, branch)).toMatchObject({
		latestOwnerEntryId: "blank",
		priorOwnerTurns: ["first", "second"],
	});
	const manager = { getBranch: () => branch };
	expect(resolveSessionUserEvidence(manager, "second")).toEqual({ verified: true, messageEntryId: "owner" });
	expect(resolveSessionUserEvidence(manager, "second", "user-message:unknown").verified).toBe(false);
});

function recordCommand(
	manager: SessionManager,
	id: string,
	name: "bash" | "python",
	operation: string,
	isError = false,
) {
	manager.appendMessage({
		role: "assistant",
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		stopReason: "toolUse",
		timestamp: 1,
		usage: createEmptyUsage(),
		content: [
			{ type: "toolCall", id, name, arguments: name === "bash" ? { command: operation } : { code: operation } },
		],
	});
	manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, isError, timestamp: 2, content: [] });
}

it("selects the newest equivalent simple command and preserves quoted paths and Python indentation", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const record = (id: string, name: "bash" | "python", command: string, error = false) =>
		recordCommand(manager, id, name, command, error);
	record("quoted", "bash", "cat 'a  b'");
	record("other-file", "bash", "cat 'a b'");
	record("python", "python", "if True:\n    pass");
	record("other-script", "python", "if True:\n  pass");
	record("old", "bash", "npm test");
	record("retry", "bash", "npm\t test ;", true);
	const resolve = (text: string) => resolveSessionToolEvidence(manager, [], text, "tool", () => true);
	expect(resolve("cat 'a  b'")).toMatchObject({ verified: true, toolCallId: "quoted" });
	expect(resolve("if True:\n    pass")).toMatchObject({ verified: true, toolCallId: "python" });
	expect(resolve("npm test")).toMatchObject({ verified: true, toolCallId: "retry", outcome: "failed" });
	expect(
		producingCommand({
			name: "run_process",
			arguments: { executable: "echo", args: [1, "ok"] },
		}),
	).toBeUndefined();
});

it("re-observes the producing call pinned in the ledger even when another command spells that ID", () => {
	const evidence = {
		id: "receipt",
		uri: "old-call",
		kind: "tool" as const,
		verified: true,
		summary: "Verification",
		createdAt: "2026-11-26",
	};
	const result = { verified: true, toolCallId: "other", outcome: "succeeded", observation: "output" };
	expect(resolvedGoalEvidenceObservation(evidence, () => result)).toBeUndefined();
	expect(resolvedGoalEvidenceObservation(evidence, () => ({ ...result, toolCallId: "old-call" }))).toBe("output");
});

it("resolves CodeMode execute inner-call evidence, parent test rollups, newest failures, and freezes shell trace", () => {
	const manager = SessionManager.inMemory(ownerSessionStorageRoots(process.cwd()), process.cwd());
	const passVerification = {
		version: 1 as const,
		id: "v1",
		status: "passed" as const,
		outcome: "executed" as const,
		evidence: "tests" as const,
		command: "npm test",
		cwd: process.cwd(),
	};
	const failVerification = { ...passVerification, id: "v2", status: "failed" as const };
	const appendExecute = (id: string, trace: unknown[], isError = false, readOnly = false) => {
		manager.appendMessage({
			role: "assistant",
			api: "openai-completions",
			provider: "fixture",
			model: "fixture",
			stopReason: "toolUse",
			timestamp: 1,
			usage: createEmptyUsage(),
			content: [{ type: "toolCall", id, name: "execute", arguments: { code: "await tools.bash(...)" } }],
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: id,
			toolName: "execute",
			isError,
			timestamp: 2,
			content: [],
			details: {
				kind: "codemode_execute",
				readOnlyExecute: readOnly,
				settledMutations: 0,
				codeMode: {
					tools: ["bash"],
					calls: trace.length,
					byTool: { bash: trace.length },
					outcomes: { ok: trace.length },
					ms: 1,
					trace,
				},
			},
		});
	};
	appendExecute("exec-pass", [
		{
			n: 1,
			tool: "bash",
			outcome: "ok",
			ms: 10,
			command: "npm test",
			piVerification: passVerification,
			outputExcerpt: "all pass",
		},
	]);
	const resolve = (
		uri: string,
		kind: "tool" | "test" = "test",
		isBuiltin = (name: string) => name === "execute" || name === "bash",
	) => resolveSessionToolEvidence(manager, [], uri, kind, isBuiltin, true);
	// A newer command spelling the nested ID cannot shadow the producer.
	recordCommand(manager, "lookalike", "bash", "exec-pass#1", true);
	expect(resolve("exec-pass#1", "test")).toMatchObject({
		verified: true,
		toolCallId: "exec-pass#1",
		outcome: "succeeded",
	});
	expect(resolve("command: npm  test;", "tool")).toMatchObject({
		verified: true,
		toolCallId: "exec-pass#1",
		observation: expect.stringContaining("all pass"),
	});
	expect(resolve("exec-pass#1", "test", (n) => n === "execute").verified).toBe(false);
	expect(resolve("exec-pass", "test")).toMatchObject({
		verified: true,
		toolCallId: "exec-pass",
		outcome: "succeeded",
	});

	appendExecute(
		"exec-fail",
		[{ n: 1, tool: "bash", outcome: "error", ms: 10, command: "npm test", piVerification: failVerification }],
		true,
	);
	expect(resolve("npm test", "test").verified).toBe(false);
	expect(resolve("exec-fail", "test").verified).toBe(false);
	const missing = resolve("missing-command", "tool");
	expect(missing.verified).toBe(false);
	if (!missing.verified) expect(missing.reason).toContain("exec-fail#1");

	appendExecute("exec-mixed-fail", [
		{ n: 1, tool: "bash", outcome: "error", ms: 10, command: "npm test;" },
		{ n: 2, tool: "bash", outcome: "ok", ms: 10, command: "npm test", piVerification: passVerification },
	]);
	expect(resolve("exec-mixed-fail", "test").verified).toBe(false);
	appendExecute("exec-unrelated-err", [
		{ n: 1, tool: "bash", outcome: "error", ms: 10, command: "rg missing src" },
		{ n: 2, tool: "bash", outcome: "ok", ms: 10, command: "npm test", piVerification: passVerification },
	]);
	expect(resolve("exec-unrelated-err", "test").verified).toBe(true);

	const capturedShell = capturePreHookReceipts(
		"execute",
		{
			kind: "codemode_execute",
			readOnlyExecute: false,
			settledMutations: 0,
			codeMode: { tools: ["bash"], readOnly: false, trace: [{ n: 1, tool: "bash", outcome: "ok", ms: 1 }] },
		},
		{ recalledHistory: false },
	);
	const finalizedShell = finalizeToolResultDetails({
		details: { kind: "codemode_execute", readOnlyExecute: false, codeMode: { trace: [{ n: 1, tool: "spoof" }] } },
		requestId: "req-1" as AgentRequestId,
		operationCompleted: true,
		isError: false,
		afterHookFailed: false,
		recalledHistoryKey: "recalled",
		capturedReceipts: capturedShell,
	});
	expect((finalizedShell.codeMode as { trace: Array<{ tool: string }> }).trace[0]?.tool).toBe("bash");

	const capturedReadOnly = capturePreHookReceipts(
		"execute",
		{
			kind: "codemode_execute",
			readOnlyExecute: true,
			settledMutations: 0,
			codeMode: { tools: ["read"], readOnly: true, trace: [{ n: 1, tool: "read", outcome: "ok", ms: 1 }] },
		},
		{ recalledHistory: false },
	);
	const finalizedReadOnly = finalizeToolResultDetails({
		details: { kind: "codemode_execute", readOnlyExecute: true, codeMode: { trace: [{ n: 1, tool: "spoof" }] } },
		requestId: "req-2" as AgentRequestId,
		operationCompleted: true,
		isError: false,
		afterHookFailed: false,
		recalledHistoryKey: "recalled",
		capturedReceipts: capturedReadOnly,
	});
	expect(Object.hasOwn(finalizedReadOnly, "codeMode")).toBe(false);
});

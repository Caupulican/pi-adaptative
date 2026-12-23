import { createEmptyUsage } from "@caupulican/pi-ai";
import { expect, it } from "vitest";
import { workerExecutionEvidence } from "../src/core/delegation/worker-attempt-tools.ts";
import { WorkerMutationEvidence } from "../src/core/delegation/worker-mutation-evidence.ts";
import {
	commandReceiptFor,
	recordCommandReceipt,
	workerCommandCheckCitation,
} from "../src/core/delegation/worker-receipts.ts";
import { collectClaimReceipts } from "../src/core/system-one/claim-delivery.ts";
import { stampToolInvocation } from "../src/kernel/tool-invocation-receipt.ts";

function workerCheck(
	tool: string,
	args: Record<string, unknown>,
	exitCode: number,
	verification?: Record<string, unknown>,
) {
	const isError = exitCode !== 0;
	const details = stampToolInvocation(
		{ exitCode, ...verification },
		{
			version: 1,
			requestId: "request",
			execution: "completed",
			operationStatus: isError ? "error" : "success",
			postprocessingFailures: [],
		},
	);
	const receipt = commandReceiptFor({
		requestId: "request",
		toolCallId: "call",
		toolName: tool,
		args,
		isError,
		result: { details },
	})!;
	return collectClaimReceipts(
		[
			{
				role: "assistant",
				api: "openai-completions",
				provider: "fixture",
				model: "fixture",
				timestamp: 1,
				usage: createEmptyUsage(),
				stopReason: "toolUse",
				content: [{ type: "toolCall", name: tool, id: "call", arguments: args }],
			},
			{ role: "toolResult", toolCallId: "call", toolName: tool, content: [], timestamp: 2, isError, details },
		],
		[receipt],
	);
}

it("requires a genuine static check before a cited worker command can support a checks claim", () => {
	const noChecks = { checks: { passed: 0, failed: 0 }, tests: { passed: 0, failed: 0 } };
	for (const command of [
		"echo passed",
		"cat scripts/check-contract.mjs",
		"vitest run",
		"tsc --version",
		`tsc --noEmit ${"a".repeat(800)} || echo passed`,
	]) {
		expect(workerCheck("bash", { command }, 0)).toMatchObject(noChecks);
	}
	expect(workerCheck("python", { code: 'print("tsc --noEmit")' }, 0)).toMatchObject(noChecks);
	expect(workerCheck("run_process", { executable: "echo", args: ["tsc --noEmit"] }, 0)).toMatchObject(noChecks);
	expect(workerCheck("bash", { command: "npm run check:contracts" }, 0)).toMatchObject({ checks: { passed: 1 } });
	expect(workerCheck("run_process", { executable: "tsc", args: ["--noEmit"] }, 2)).toMatchObject({
		checks: { passed: 0, failed: 1 },
		tests: { failed: 0 },
	});
	expect(
		workerCheck("bash", { command: "tsc --noEmit" }, 0, {
			piVerification: { version: 1, id: "partial", status: "failed", outcome: "unconfirmed" },
		}),
	).toMatchObject(noChecks);
});

it("keeps command evidence without advertising disabled report checks", () => {
	const call = {
		requestId: "request",
		toolCallId: "call",
		toolName: "bash",
		args: { command: "pwd" },
		isError: false,
		result: { details: { exitCode: 0 } },
	};
	const receipt = commandReceiptFor(call)!;
	for (const enabled of [true, false]) {
		const receipts: (typeof receipt)[] = [];
		const note = recordCommandReceipt(receipts, call, enabled);
		expect(receipts).toEqual([receipt]);
		expect(note).toBe(
			enabled
				? `Host command receipt. For submit_report.checks, use ${workerCommandCheckCitation(receipt)}`
				: undefined,
		);
	}
});

it("bounds nested carrier command receipts to the last 12 citations without polluting successfulMutations", () => {
	const commandReceipts: ReturnType<typeof commandReceiptFor>[] = [];
	const successfulMutations = new Map();
	const carrierReceipts = new Map<string, string>();
	const mutations = new WorkerMutationEvidence({
		attemptId: "carrier-receipts",
		cwd: process.cwd(),
		shellReadOnly: true,
		store: {
			getMutationProgress: () => ({ changedFiles: [], uncertain: false, matched: false }),
			recordChangedFile: () => {},
			recordNativeWriteProgress: () => {},
			recordUncertainMutation: () => {},
		},
		onPersistenceFailure: () => {},
	});
	const observer = workerExecutionEvidence({
		admittedCalls: new Set(["exec-1"]),
		mutations,
		successfulMutations,
		carrierReceipts,
		commandReceipts: commandReceipts as never,
		reportHandshake: true,
		reportCapture: {},
		requestId: () => "req-1",
	});
	observer.start("exec-1", "execute", {});
	for (let i = 0; i < 15; i++) {
		observer.start(`cmd-${i}`, "bash", { command: `echo ${i}` }, "exec-1");
		observer.end(`cmd-${i}`, { content: [], details: { exitCode: 0 } });
	}
	observer.end("exec-1", { content: [], details: {} });
	expect(successfulMutations.size).toBe(0);
	const note = carrierReceipts.get("exec-1")!;
	expect(note).toContain("last 12");
	expect(note).toContain("Earlier receipts omitted (3).");
	expect((note.match(/receiptId/g) ?? []).length).toBe(12);
});

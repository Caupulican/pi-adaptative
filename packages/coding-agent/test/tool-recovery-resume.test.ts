import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	isolatedValidationHook,
	recordIsolatedToolExecutionFailure,
} from "../src/core/isolated-completion-telemetry.ts";
import { ToolRecoveryLogger } from "../src/core/tool-recovery-logger.ts";
import { updatePersistedToolRecoveryStats } from "../src/core/tool-recovery-stats.ts";

it("resumes after the saved summary and the rotated tail, without replaying duplicates or another session", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-recovery-resume-"));
	try {
		let sessionId = "original";
		const eventLogPath = join(dir, "events.jsonl");
		const open = () =>
			new ToolRecoveryLogger({
				enabled: true,
				readOnly: true,
				eventLogPath,
				failureCorpusPath: join(dir, "failures.jsonl"),
				session: {
					getSessionId: () => sessionId,
					getEntries: () => [
						{
							type: "custom",
							id: "broken",
							parentId: null,
							timestamp: new Date(0).toISOString(),
							customType: "tool_argument_validation",
							data: { version: 1 },
						},
					],
				},
			});
		const event = {
			outcome: "repaired" as const,
			tool: "edit",
			failureModes: [],
			repairsApplied: [],
			taught: "none" as const,
			executionOutcome: "succeeded" as const,
		};
		const first = open().recordToolArgumentValidation(event)!;
		updatePersistedToolRecoveryStats(eventLogPath, first);
		const row = (recordId: string) => JSON.stringify({ ...first, recordId });
		writeFileSync(
			eventLogPath,
			[
				row("original:0"),
				row("original:3"),
				row("original:9007199254740991"),
				"{",
				row("original:2"),
				row("original:2"),
			].join("\n"),
		);
		const resumed = open();
		expect(resumed.validationStats().repaired).toBe(3);
		const next = resumed.recordToolArgumentValidation(event)!;
		expect(next.recordId).toBe("original:4");
		expect(resumed.validationStats().repaired).toBe(4);
		updatePersistedToolRecoveryStats(eventLogPath, next);
		expect(open().validationStats().repaired).toBe(4);
		sessionId = "next";
		expect(resumed.validationStats().repaired).toBe(0);
		expect(resumed.recordToolArgumentValidation(event)?.recordId).toBe("next:0");
		sessionId = "original";
		expect(resumed.recordToolArgumentValidation(event)?.recordId).toBe("original:5");
		sessionId = "next";
		expect(resumed.validationStats().repaired).toBe(1);
		expect(resumed.recordToolArgumentValidation(event)?.recordId).toBe("next:1");
		sessionId = "original";
		writeFileSync(eventLogPath, row("original:9007199254740989"));
		const exhausted = open();
		expect(exhausted.recordToolArgumentValidation(event)?.recordId).toBe("original:9007199254740990");
		expect(exhausted.recordToolArgumentValidation(event)).toBeUndefined();
		expect(exhausted.getStats().dropped).toBe(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("routes isolated validation and execution failures without double-logging foreground models", () => {
	const fgHook = vi.fn();
	const recordVal = vi.fn();
	const recordFail = vi.fn();
	const logger = {
		recordToolArgumentValidation: recordVal,
		recordToolExecutionFailure: recordFail,
	};
	const event = {
		outcome: "repaired" as const,
		tool: "edit",
		failureModes: [],
		repairsApplied: [],
		taught: "none" as const,
		executionOutcome: "succeeded" as const,
	};
	isolatedValidationHook(true, { onToolArgumentValidation: fgHook }, logger)?.(event);
	expect(fgHook).toHaveBeenCalledTimes(1);
	expect(recordVal).not.toHaveBeenCalled();

	isolatedValidationHook(false, { onToolArgumentValidation: fgHook }, logger)?.(event);
	expect(fgHook).toHaveBeenCalledTimes(1);
	expect(recordVal).toHaveBeenCalledWith(event);

	recordIsolatedToolExecutionFailure(
		{
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "bash",
			result: { details: { exitCode: 1 } },
			isError: true,
		},
		{ provider: "p", id: "worker-m" },
		logger,
	);
	expect(recordFail).toHaveBeenCalledWith({
		provider: "p",
		model: "worker-m",
		tool: "bash",
		details: { exitCode: 1 },
	});
	recordIsolatedToolExecutionFailure(
		{ type: "tool_execution_end", toolCallId: "t2", toolName: "bash", result: {}, isError: false },
		{ provider: "p", id: "worker-m" },
		logger,
	);
	expect(recordFail).toHaveBeenCalledTimes(1);
});
